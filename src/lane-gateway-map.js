'use strict';

// lane-gateway-map.js -- maps cloud lane ids to the systemd user unit that serves them.
//
// The mapping is the single source of truth for which gateway unit serves which cloud lane. The gateway-control module consults this mapping when it cannot
// discover a unit by port (e.g. the unit file is not yet on disk or the port is not yet written into it). A lane not present in the map has no gateway and
// cannot be pinned: the caller gets null from gatewayUnitFor and refuses.
//
// Entries are added one at a time as new cloud-providers gateways are provisioned. Each entry is a lane id (as it appears in src/lanes.js) mapped to a
// systemd unit name (the file in ~/.config/systemd/user/).

const LANE_GATEWAY_MAP = {
  'worker-cloud': 'cloud-providers-gw1.service',
};

module.exports = { LANE_GATEWAY_MAP };
