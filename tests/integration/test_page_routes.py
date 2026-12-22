import pytest

from app import create_app
from app.media import Media
from conversation import service


@pytest.fixture
def app(tmp_path):
    app = create_app({
        "TESTING": True,
        "SECRET_KEY": "page-routes-test",
        "MEMORY_DB": tmp_path / "memory.sqlite",
        "AVATAR_ROOT": tmp_path,
        "DIALOGUE_PROVIDER": False,
        "MEDIA": Media(),
    })
    yield app
    app.extensions["psyche_memory"].close()
    service.configure()


@pytest.fixture
def avatar_assets(tmp_path):
    for name, contents in {
        "web/avatar-preview/index.html": "<title>Avatar route test</title>",
        "web/avatar-preview/v4/index.html": "<title>Avatar route test</title>",
        "assets/avatar/manifest.json": "{}",
        "assets/scene/manifest.json": "{}",
    }.items():
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(contents, encoding="utf-8")


def test_home_uses_the_user_mode_when_avatar_is_available(app, avatar_assets):
    response = app.test_client().get("/", follow_redirects=True)

    assert [redirect.location for redirect in response.history] == [
        "/user",
        "/web/avatar-preview/v4/index.html?live=1&ui=user",
    ]
    assert response.status_code == 200
    assert "<title>Avatar route test</title>" in response.text


@pytest.mark.parametrize(("path", "destination"), [
    ("/user", "/web/avatar-preview/v4/index.html?live=1&ui=user"),
    ("/demo", "/web/avatar-preview/v4/index.html?live=1&ui=defense"),
])
def test_each_entry_point_selects_its_mode_and_initializes_session(
    app, avatar_assets, path, destination,
):
    client = app.test_client()
    bootstrap_path = "/api/session/bootstrap"
    headers = {"X-Page-ID": "test-page"}
    assert client.get(bootstrap_path, headers=headers).status_code == 401

    response = client.get(path)
    assert response.status_code == 302
    assert response.location == destination
    assert client.get(bootstrap_path).status_code == 400

    bootstrap = client.get(bootstrap_path, headers=headers)
    assert bootstrap.status_code == 200
    assert bootstrap.json["session_id"]
    assert bootstrap.json["ws_path"] == "/ws/session"


@pytest.mark.parametrize("path", ["/", "/user", "/demo", "/integration"])
def test_integration_is_available_when_avatar_assets_are_missing(app, path):
    response = app.test_client().get(path, follow_redirects=True)

    assert response.status_code == 200
    assert "/static/integration.js" in response.text


@pytest.mark.parametrize(("session_close", "archive_close", "consent"), [
    (False, False, False),
    (True, True, False),
    (False, True, True),
    (True, True, True),
])
def test_bootstrap_reports_available_close_apis(
    app, avatar_assets, monkeypatch, session_close, archive_close, consent,
):
    # Simulate independent rollout of the two integration routes.
    for name, available in [
        ("close_session", session_close),
        ("close_archive", archive_close),
        ("archive_consent", consent),
    ]:
        if available:
            monkeypatch.setitem(app.view_functions, name, lambda: ("", 204))
        else:
            monkeypatch.delitem(app.view_functions, name, raising=False)

    client = app.test_client()
    client.get("/user")
    response = client.get("/api/session/bootstrap", headers={"X-Page-ID": "page"})
    assert response.json["features"]["session_close"] is session_close
    assert response.json["features"]["archive_close"] is (archive_close and consent)
