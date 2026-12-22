import json
import sys

from six import ensure_binary

request = json.load(sys.stdin)
if request["protocol"] != 1 or request["outputs"] != ["size"]:
    sys.exit(1)

length = len(ensure_binary(request["settings"]["message"]))
result = {
    "state": "healthy" if length else "unhealthy",
    "measurements": {"length": length},
}
print(json.dumps({"protocol": 1, "results": {"size": result}}))
