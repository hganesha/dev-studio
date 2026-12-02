#!/usr/bin/env bash
# End-to-end conformance scenario against the node-service fixture (§54 MVP criteria).
B=${B:-http://localhost:8080/api}; J='content-type: application/json'
curl -s -XPOST $B/demo/bootstrap -H "$J" -d '{}' >/dev/null
REPO=$(curl -s $B/repositories | python3 -c "import json,sys; print([r['id'] for r in json.load(sys.stdin) if r['name']=='node-service'][0])")
INI=$(curl -s -XPOST $B/initiatives -H "$J" -d "{\"title\":\"Greeting helpers\",\"workflow\":\"demo\",\"objective\":\"Add farewell and shout helpers and document the API\",\"repositoryIds\":[\"$REPO\"]}" | python3 -c "import json,sys; print(json.load(sys.stdin)['id'])")
PLAN=$(curl -s -XPOST $B/initiatives/$INI/plan -H "$J" -d '{}' | python3 -c "import json,sys; print(json.load(sys.stdin)['id'])")
echo "INI=$INI PLAN=$PLAN REPO=$REPO" > /tmp/ids
curl -s -XPOST $B/plans/$PLAN/approve -H "$J" -d '{}' >/dev/null
curl -s -XPOST $B/plans/$PLAN/dispatch-ready -H "$J" -d '{}' | python3 -c "import json,sys; [print(x.get('executionId'), x.get('workPackageId'), x.get('state'), x.get('error') or '') for x in json.load(sys.stdin)]"
