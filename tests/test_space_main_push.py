from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import scripts.space_main_push as space_main_push


ROOT_DIR = Path(__file__).resolve().parents[1]


class SpaceMainPushTest(unittest.TestCase):
    def test_waits_until_the_previous_main_commit_is_three_minutes_old(self) -> None:
        self.assertEqual(space_main_push.seconds_until_clear(1_000, 1_010), 170)
        self.assertEqual(space_main_push.seconds_until_clear(1_000, 1_180), 0)
        self.assertEqual(space_main_push.seconds_until_clear(1_000, 1_500), 0)

    def test_research_workflows_publish_away_from_main(self) -> None:
        for name in ("gap-go-observation.yml", "swing-data-first-observation.yml"):
            workflow = (ROOT_DIR / ".github" / "workflows" / name).read_text(encoding="utf-8")
            self.assertIn("bash scripts/publish_live_data.sh", workflow)
            self.assertNotIn('git push origin "HEAD:$BRANCH"', workflow)


def test_live_data_overlay_and_concurrent_search_publish(tmp_path):
    import subprocess

    script = ROOT_DIR / "scripts/publish_live_data.sh"

    def run(directory, *args, check=True):
        return subprocess.run(args, cwd=directory, capture_output=True, text=True, check=check)

    remote = tmp_path / "origin"
    run(tmp_path, "git", "init", "--bare", str(remote))
    paths = ("data/search_universe.json", "data/cache/stock-search.json", "web/public/api/stock-search.json")
    logs = ("data/cache/trade-logs.json", "web/public/api/trade-logs.json")
    state = "data/cache/web-notification-state.json"

    def write_history(repo, day, *, replace=False):
        rows = [{"slotId": str(n)} for n in range(15, day + 1)]
        if replace:
            rows[0]["slotId"] = "replacement"
        for path in logs:
            (repo / path).write_text(json.dumps({"rows": rows}))
        (repo / state).write_text(json.dumps({
            "collecting": {"sentKeys": ["receipt"]},
            "collectingLastBuy": {"key": {"at": f"2026-12-{day}T10:00:00+09:00", "price": 23070}},
        }))

    for name in ("refresh", "research"):
        repo = tmp_path / name
        run(tmp_path, "git", "init", "-b", "main", name)
        run(repo, "git", "remote", "add", "origin", remote.as_uri())
        for path in paths:
            (repo / path).parent.mkdir(parents=True, exist_ok=True)
            (repo / path).write_text("old")
        write_history(repo, 15)
        run(repo, "git", "add", ".")
        run(repo, "git", "-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "-m", "base")
        if name == "refresh":
            assert run(repo, "bash", script, "no-overlay", check=False).returncode != 0
            run(repo, "git", "push", "origin", "HEAD:live-data")
        run(repo, "bash", script, "--overlay")
    refresh = tmp_path / "refresh"
    for path in paths:
        (refresh / path).write_text("new")
    write_history(refresh, 16)
    run(refresh, "git", "add", ".")
    run(refresh, "bash", script, "refresh")
    repo = tmp_path / "research"
    (repo / "data/research").write_text("result")
    run(repo, "git", "add", "data/research")
    run(repo, "bash", script, "research")
    for path in paths:
        assert run(remote, "git", "show", f"live-data:{path}").stdout == "new"
    assert run(remote, "git", "show", "live-data:data/research").stdout == "result"
    for path in (*logs, state):
        assert run(remote, "git", "show", f"live-data:{path}").stdout == (refresh / path).read_text()

    # A stale writer cannot silently discard a new cooldown or trade.
    write_history(refresh, 17)
    run(refresh, "git", "add", ".")
    run(refresh, "bash", script, "advance")
    write_history(repo, 18)
    run(repo, "git", "add", ".")
    conflict = run(repo, "bash", script, "conflict", check=False)
    assert conflict.returncode and "Concurrent signal history" in conflict.stderr

    run(repo, "bash", script, "--overlay")
    head = run(remote, "git", "rev-parse", "live-data").stdout
    for failure in ("lost", "reset", "rollback", "price", "mismatch"):
        write_history(repo, 17, replace=failure == "lost")
        if failure == "reset":
            (repo / state).write_text("{}")
        elif failure == "rollback":
            (repo / state).write_text((repo / state).read_text().replace("12-17", "12-15"))
        elif failure == "price":
            (repo / state).write_text((repo / state).read_text().replace("23070", "23105"))
        elif failure == "mismatch":
            (repo / logs[0]).write_text('{"rows":[]}')
        run(repo, "git", "add", ".")
        assert run(repo, "bash", script, failure, check=False).returncode
        assert run(remote, "git", "rev-parse", "live-data").stdout == head


if __name__ == "__main__":
    unittest.main()
