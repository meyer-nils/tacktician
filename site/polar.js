// Boat polars: how fast a boat sails at a given wind speed and angle.

export const TWS_STEP = 0.25; // knots between rows of the dense lookup table
export const DRIFT = 0.05; // knots made good in next to no wind; stands in for waiting

const radians = (degrees) => (degrees * Math.PI) / 180;

// Linear interpolation through ascending `xs`, held flat beyond either end
function interpolate(x, xs, ys) {
  if (x <= xs[0]) return ys[0];
  const last = xs.length - 1;
  if (x >= xs[last]) return ys[last];
  let i = 0;
  while (xs[i + 1] < x) i++;
  return ys[i] + ((ys[i + 1] - ys[i]) * (x - xs[i])) / (xs[i + 1] - xs[i]);
}

// A dense boat speed table built from an ORC velocity prediction.
//
// `table[row * 360 + a]` is the boat speed in knots at a true wind speed of
// `row * TWS_STEP` knots, on a course `a` whole degrees clockwise of the
// direction the wind comes from. Inside the no-go zone it is zero: such a
// course cannot be sailed and has to be tacked.
export class Polar {
  // `vpp` holds `speeds` and `angles`, the boat speed `rows[angle][speed]`, and
  // per wind speed the `beatAngle`, `beatVmg`, `runAngle` and `runVmg`.
  constructor(vpp) {
    this.speeds = vpp.speeds;
    this.beatAngles = vpp.beatAngle;

    // One curve per tabulated wind speed. The certificate gives the best beat
    // and run as velocity made good, so convert those to boat speed.
    this.curves = vpp.speeds.map((_, i) => {
      const beat = vpp.beatAngle[i], run = vpp.runAngle[i];
      const points = new Map(vpp.angles.map((angle, a) => [angle, vpp.rows[a][i]]));
      points.set(beat, vpp.beatVmg[i] / Math.cos(radians(beat)));
      if (run < 180) points.set(run, vpp.runVmg[i] / Math.cos(radians(180 - run)));
      // Dead downwind is not tabulated; the best run VMG bounds it.
      if (!points.has(180)) points.set(180, vpp.runVmg[i]);
      const known = [...points.keys()].sort((a, b) => a - b);
      const values = known.map((angle) => points.get(angle));
      return Float64Array.from({ length: 181 }, (_, angle) => interpolate(angle, known, values));
    });

    // Interpolate across wind speed. Below the lightest tabulated wind the
    // drive falls with the square of the wind speed, as the force on the sails
    // does, while the hull's drag stays: a cruiser that makes half its speed
    // in half the wind would be far too quick in a near calm. Above the
    // strongest wind the boat holds its speed.
    const top = vpp.speeds[vpp.speeds.length - 1];
    this.rows = Math.round(top / TWS_STEP) + 1;
    this.table = new Float32Array(this.rows * 360);
    const knots = [0, ...vpp.speeds];
    for (let row = 0; row < this.rows; row++) {
      const tws = row * TWS_STEP;
      const beat = Math.floor(interpolate(tws, vpp.speeds, vpp.beatAngle));
      for (let angle = beat; angle <= 180; angle++) {
        const lightest = vpp.speeds[0];
        const speed = tws < lightest
          ? this.curves[0][angle] * (tws / lightest) ** 2
          : interpolate(tws, knots, [0, ...this.curves.map((curve) => curve[angle])]);
        this.table[row * 360 + angle] = this.table[row * 360 + ((360 - angle) % 360)] =
          Math.max(speed, DRIFT);
      }
    }
  }

  // The same boat sailed at a share of its speeds, as by a crew in no hurry
  scaled(factor) {
    if (factor === 1) return this;
    return Object.assign(Object.create(Polar.prototype), this, {
      table: this.table.map((speed) => speed * factor),
      curves: this.curves.map((curve) => curve.map((speed) => speed * factor)),
    });
  }

  // Where the row for a wind speed starts in `table`
  row(tws) {
    return Math.min(Math.round(tws / TWS_STEP), this.rows - 1) * 360;
  }

  // Boat speed in knots at a true wind angle and speed
  speed(twa, tws) {
    return this.table[this.row(tws) + (Math.round(Math.abs(twa)) % 360)];
  }

  // The fastest the boat goes in any wind up to `tws`
  maxSpeed(tws) {
    let top = 0;
    const end = this.row(tws) + 360;
    for (let i = 0; i < end; i++) top = Math.max(top, this.table[i]);
    return top;
  }

  // The tabulated curves, from the beat angle to dead downwind
  chart() {
    return this.speeds.map((tws, i) => {
      const angles = [];
      for (let angle = Math.floor(this.beatAngles[i]); angle <= 180; angle += 2) angles.push(angle);
      return { tws, angles, speeds: angles.map((angle) => this.curves[i][angle]) };
    });
  }
}

// The boats of the ORC database, searchable by type, name or sail number.
export class Boats {
  static async load(folder = "data/") {
    const [index, polars] = await Promise.all([
      // (asked of the server each time, which says if they are unchanged: a
      // browser's kept copy of the list may be older than this page)
      fetch(`${folder}boats.json`, { cache: "no-cache" }).then((response) => response.json()),
      fetch(`${folder}polars.bin`, { cache: "no-cache" }).then((response) => response.arrayBuffer()),
    ]);
    return new Boats(index, polars);
  }

  constructor(index, polars) {
    this.angles = index.angles;
    this.speeds = index.speeds;
    this.list = index.boats.map(([type, name, sailnumber, draft, length = 0], id) => ({ id, type, name, sailnumber, draft, length }));
    // Typical production cruisers, to start a first visit with
    this.suggested = index.suggested ?? [];
    this.haystack = this.list.map((b) => `${b.type} ${b.name} ${b.sailnumber}`.toLowerCase());
    this.polars = new DataView(polars);
    this.built = new Map();
  }

  search(query, limit = 30) {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const found = [];
    for (let i = 0; i < this.list.length && found.length < 500; i++) {
      if (words.every((word) => this.haystack[i].includes(word))) found.push(this.list[i]);
    }
    const key = (boat) => `${boat.type}\n${boat.name}`.toLowerCase();
    return found.sort((a, b) => key(a).localeCompare(key(b))).slice(0, limit);
  }

  // The first boat of a type, or the first boat of all if there is none
  find(type) {
    return this.list.find((boat) => boat.type === type) ?? this.list[0];
  }

  // The polar of a boat, unpacked from 16-bit hundredths: the speed at every
  // angle and wind speed, then four values per wind speed
  polar(id) {
    if (!this.built.has(id)) {
      const perSpeed = this.speeds.length, perBoat = (this.angles.length + 4) * perSpeed;
      const read = (block) => Array.from({ length: perSpeed }, (_, i) =>
        this.polars.getUint16((id * perBoat + block * perSpeed + i) * 2, true) / 100);
      const blocks = this.angles.length;
      this.built.set(id, new Polar({
        speeds: this.speeds,
        angles: this.angles,
        rows: this.angles.map((_, a) => read(a)),
        beatAngle: read(blocks),
        beatVmg: read(blocks + 1),
        runAngle: read(blocks + 2),
        runVmg: read(blocks + 3),
      }));
    }
    return this.built.get(id);
  }
}
