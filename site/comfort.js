// How comfortable a passage is: a rating of the wind and the sea a route
// meets, told with its other figures. The router does not look at it: it
// plans the quickest way, and this says how that way feels.
//
// At each moment the wind and the sea each take away from the comfort, a
// share from 0 (none of it) to 1 (all), and the two are taken together as
// what is left after both.

const clamp = (x) => Math.min(Math.max(x, 0), 1);

// The wind felt on board, in knots, takes nothing up to `EASY` and all from
// `HARD`: the apparent wind, so that a beat counts for more than a run in
// the same wind.
const EASY = 15, HARD = 35;

// The waves count by their height in metres, against the boat's length:
// nothing up to `SMALL` of it, all from `HIGH` of it. A boat of unknown
// length is taken for one of `LENGTH` metres.
const SMALL = 0.05, HIGH = 0.25, LENGTH = 10;
// They count for more the steeper they are, their height over their length
// (1.56 m for each second of their period, squared, in deep water): as they
// are at a steepness of `STEEP`, a wind sea's, and no less than `SWELL` nor
// more than `CHOP` of that, as a long swell and a short chop.
const STEEP = 0.04, SWELL = 0.4, CHOP = 1.5;
// A current they run against shortens and heightens them, and one they run
// with lengthens and lowers them, as waves do that meet a current in deep
// water: those that travel at `c` in still water travel at
// c (1 + √(1 + 4 U / c)) / 2 over a current of `U` their way, their length
// changed by the square of that share, and their height by c / √(c' (c' + 2 U))
// for their new speed `c'`. A current of a quarter of their speed against
// them would stop them; it is taken for no more than `STOPPING` of that.
const STOPPING = 0.8, KNOT = 1852 / 3600;
// The shares by which a current of `knots` the way the waves run (against
// them: negative) changes the height and the length of waves of a `period`
// in seconds, as `[height, length]`
export function onCurrent(period, knots) {
  const c = (9.81 * period) / (2 * Math.PI), u = Math.max((knots * KNOT) / c, -STOPPING / 4);
  const speed = (1 + Math.sqrt(1 + 4 * u)) / 2;
  return [1 / Math.sqrt(speed * (speed + 2 * u)), speed * speed];
}
// And by where they come from, in degrees off the bow, as `[angle, share]`:
// most from ahead, where the boat slams, and abeam, where it rolls, least
// from astern. Under motor, with no sail to steady it, it rolls more.
const SAILING = [[0, 1], [60, 0.85], [90, 1], [180, 0.6]];
const MOTORING = [[0, 1], [60, 0.9], [90, 1.3], [180, 0.7]];

function share(table, angle) {
  const k = Math.max(table.findIndex(([at]) => at >= angle), 1);
  const [a, low] = table[k - 1], [b, high] = table[k];
  return low + ((high - low) * (angle - a)) / (b - a);
}

// What the wind takes of the comfort: of `tws` knots, `twa` degrees off the
// bow, on a boat making `speed` knots through the water
export function windDiscomfort({ tws, twa, speed }) {
  const a = (Math.abs(twa) * Math.PI) / 180;
  const apparent = Math.hypot(tws * Math.sin(a), tws * Math.cos(a) + speed);
  return clamp((apparent - EASY) / (HARD - EASY));
}

// What the sea takes: waves of a significant `height` in metres and a
// `period` in seconds (not known: as steep as a wind sea), coming from
// `angle` degrees off the bow (not known: from ahead), over a `current` of
// so many knots the way they run (against them: negative), on a boat of
// `length` metres, `motoring` or not
export function seaDiscomfort({ height, period = NaN, angle = NaN, current = 0, length = 0, motoring = false }) {
  const [higher, longer] = period > 0 && current ? onCurrent(period, current) : [1, 1];
  const met = height * higher;
  const steepness = period > 0 ? met / (1.56 * period * period * longer) : STEEP;
  const steep = Math.min(Math.max(steepness / STEEP, SWELL), CHOP);
  const from = share(motoring ? MOTORING : SAILING, angle === angle ? Math.min(Math.abs(angle), 180) : 0);
  const boat = length > 0 ? length : LENGTH;
  return clamp((met * steep * from - SMALL * boat) / ((HIGH - SMALL) * boat));
}

// The comfort of a passage, from what it meets at moments evenly apart in
// time: each `{ tws, twa, speed, motoring }` with, where the waves are known,
// `sea: { height, period, angle, current }`; on a boat of `length` metres. Gives
// `{ comfort, least, most, seas }`: the comfort over the passage, and at its
// worst and its best moment, each from 0 to 100, and the share of the
// moments with waves known (elsewhere the wind alone is rated).
export function rate(moments, length = 0) {
  let sum = 0, worst = 0, best = 1, known = 0;
  for (const moment of moments) {
    const wind = windDiscomfort(moment);
    const sea = moment.sea ? seaDiscomfort({ ...moment.sea, length, motoring: Boolean(moment.motoring) }) : 0;
    if (moment.sea) known++;
    const taken = 1 - (1 - wind) * (1 - sea);
    sum += taken;
    worst = Math.max(worst, taken);
    best = Math.min(best, taken);
  }
  const n = moments.length || 1;
  return { comfort: 100 * (1 - sum / n), least: 100 * (1 - worst), most: 100 * (1 - (moments.length ? best : 0)), seas: known / n };
}
