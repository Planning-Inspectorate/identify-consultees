import pytest

import conftest


def test_connection_params_skips_when_the_database_cannot_be_reached(monkeypatch):
    monkeypatch.setattr(conftest, "connection_params_from_env", lambda: {"server": "nope"})

    def boom(_params):
        raise OSError("down")

    monkeypatch.setattr(conftest, "connect", boom)
    with pytest.raises(pytest.skip.Exception, match="SQL Server database not available: down"):
        conftest.load_connection_params()


def test_connection_params_returns_when_the_database_connects(monkeypatch):
    monkeypatch.setattr(conftest, "connection_params_from_env", lambda: {"server": "ok"})

    class Connection:
        def close(self):
            return None

    monkeypatch.setattr(conftest, "connect", lambda _params: Connection())
    assert conftest.load_connection_params() == {"server": "ok"}


def test_fixture_returns_the_loaded_params(monkeypatch, request):
    monkeypatch.setattr(conftest, "connection_params_from_env", lambda: {"server": "ok"})

    class Connection:
        def close(self):
            return None

    monkeypatch.setattr(conftest, "connect", lambda _params: Connection())
    assert request.getfixturevalue("connection_params") == {"server": "ok"}
