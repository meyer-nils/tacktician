// Where the sun stands, worked out from the time alone: no service is asked.
// The formulas are the US Naval Observatory's approximate ones for the sun's
// place among the stars, good to about a minute of arc for two centuries
// either side of 2000, which is far finer than day and night need.

const radians = (degrees) => (degrees * Math.PI) / 180;
const DAY = 86400000;

// The twilights by the sun's altitude, in degrees: above `DAYLIGHT` it is
// day, then civil, nautical and astronomical twilight, and below `NIGHT`
// night. (The sun's disc is on the horizon at a little under nought, for its
// size and the bending of the light through the air.)
export const DAYLIGHT = -0.833;
export const TWILIGHTS = [[-6, "civil twilight"], [-12, "nautical twilight"], [-18, "astronomical twilight"]];

// The sun at a time in milliseconds: called with a latitude and longitude
// in degrees, it gives the sun's altitude there in degrees, negative below
// the horizon. The work for the time is done once, so that many places at
// one moment cost little each.
export function sunAt(time) {
  const d = time / DAY - 10957.5; // days from noon of 1 January 2000
  const g = radians(357.529 + 0.98560028 * d); // the sun's mean anomaly
  const q = 280.459 + 0.98564736 * d; // its mean longitude
  const lambda = radians(q + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)); // its longitude on the ecliptic
  const tilt = radians(23.439 - 0.00000036 * d); // of the earth's axis
  const ra = Math.atan2(Math.cos(tilt) * Math.sin(lambda), Math.cos(lambda));
  const dec = Math.asin(Math.sin(tilt) * Math.sin(lambda));
  const sidereal = radians(280.46061837 + 360.98564736629 * d); // at Greenwich
  const sinDec = Math.sin(dec), cosDec = Math.cos(dec);
  return (lat, lon) => {
    const phi = radians(lat), hour = sidereal + radians(lon) - ra;
    return (Math.asin(Math.sin(phi) * sinDec + Math.cos(phi) * cosDec * Math.cos(hour)) * 180) / Math.PI;
  };
}

// What the sun's altitude makes of the light: day, one of the twilights, or night
export function light(altitude) {
  if (altitude >= DAYLIGHT) return "daylight";
  for (const [below, name] of TWILIGHTS) if (altitude >= below) return name;
  return "night";
}
