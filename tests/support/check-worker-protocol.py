import json
from pathlib import Path
import sys

from pydantic import ValidationError

root = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(root / "packages" / "agent-core" / "worker"))

from worker_protocol import HOST_REPLIES, WIRE_MODELS, json_schema

published = json.loads((root / "packages/contracts/worker-protocol-v1.json").read_text())
assert published == json_schema(), "Regenerate packages/contracts/worker-protocol-v1.json from worker_protocol.py"

fixtures = json.loads((root / "tests/fixtures/worker-protocol-v1.json").read_text())
assert {case["schema"] for case in fixtures} == set(WIRE_MODELS), "Every Worker message needs a fixture"
for case in fixtures:
    schema = WIRE_MODELS[case["schema"]]
    try:
        schema.model_validate_json(json.dumps(case["value"]))
        accepted = True
    except ValidationError:
        accepted = False
    assert accepted == case["valid"], f'{case["name"]} has unexpected Worker validity {accepted}'

print(json.dumps({operation: schema.__name__ for operation, schema in HOST_REPLIES.items()}))
