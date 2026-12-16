// Plans routes away from the page, so that the map and its animation carry on
// while the search runs.
//
// Asked to plan on the `mesh`, with the router's input, a boat's number and
// the `pace` it is sailed at, a share of its polar's speeds, it answers with
// the route, and tells meanwhile how the search comes on; asked to `polish`,
// with the last route polished, or null if that is no quicker. Asked for a
// `route`, with the same as for `mesh`, it answers with the route planned and
// polished in one, as the page's pool of routers asks for the many routes of
// the other departures and the ensemble. The page stops a search it no
// longer needs by ending the worker and starting another.

import { planFar } from "./meshroute.js";
import { Boats } from "./polar.js";
import { NoRouteError, RouteError } from "./router.js";

const boats = Boats.load();
let last = null; // the last route planned, which `polish` works on

// A route without its `polish`, which stays here
const bare = ({ polish, ...route }) => route;

self.onmessage = async ({ data: { id, ask, input, boat, pace = 1 } }) => {
  try {
    if (ask === "route") {
      const found = await planFar({ ...input, polar: (await boats).polar(boat).scaled(pace) });
      postMessage({ id, route: bare(found.polish() ?? found) });
    } else if (ask === "mesh") {
      // On the mesh, over its cells in the input's `bbox`, which the page
      // has found it covers
      last = null;
      last = await planFar({ ...input, polar: (await boats).polar(boat).scaled(pace) }, (progress) => postMessage({ id, progress }));
      postMessage({ id, route: bare(last) });
    } else {
      const better = last && last.polish();
      postMessage({ id, route: better && bare(better) });
    }
  } catch (error) {
    const kind = error instanceof NoRouteError ? "NoRouteError" : error instanceof RouteError ? "RouteError" : "Error";
    if (kind === "Error") console.error(error);
    postMessage({ id, error: { kind, message: error.message } });
  }
};
