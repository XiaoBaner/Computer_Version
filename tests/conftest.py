"""Shared seams for tests of the pre-existing provider contract."""

import pytest

from conversation import service
from conversation.technique import TechniqueChoice


@pytest.fixture
def provider_contract_fixture(monkeypatch):
    """Run transport, deadline and safety tests with a synthetic eligible card.

    These cases isolate the existing provider contract and deliberately use fake
    responses. The actual catalog and fidelity checks are exercised separately.
    """
    select = service.select_technique
    check_fidelity = service.fidelity_failure
    card = {
        "id": "test_provider_contract",
        "name_zh": "测试替身",
        "definition": "只验证原有提供方契约",
        "allowed_moves": [], "forbidden_moves": [], "scripts": [],
        "fidelity_checks": [], "contraindications": [],
    }

    def select_for_fixture(library, text, route, **options):
        choice = select(library, text, route, **options)
        if route in {"listen", "practice", "clarify"} and choice.id != "respect_autonomy":
            return TechniqueChoice(card["id"], "test-only", "provider_contract_fixture", card)
        return choice

    def original_boundary_only(choice, *args, **options):
        if choice.id == card["id"]:
            return None
        return check_fidelity(choice, *args, **options)

    monkeypatch.setattr(service, "select_technique", select_for_fixture)
    monkeypatch.setattr(service, "fidelity_failure", original_boundary_only)
