from __future__ import annotations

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
    for name in ("refresh", "research"):
        repo = tmp_path / name
        run(tmp_path, "git", "init", "-b", "main", name)
        run(repo, "git", "remote", "add", "origin", remote.as_uri())
        for path in paths:
            (repo / path).parent.mkdir(parents=True, exist_ok=True)
            (repo / path).write_text("old")
        run(repo, "git", "add", ".")
        run(repo, "git", "-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "-m", "base")
        if name == "refresh":
            assert run(repo, "bash", script, "no-overlay", check=False).returncode != 0
            run(repo, "git", "push", "origin", "HEAD:live-data")
        run(repo, "bash", script, "--overlay")
    refresh = tmp_path / "refresh"
    for path in paths:
        (refresh / path).write_text("new")
    run(refresh, "git", "add", ".")
    run(refresh, "bash", script, "refresh")
    repo = tmp_path / "research"
    (repo / "data/research").write_text("result")
    run(repo, "git", "add", "data/research")
    run(repo, "bash", script, "research")
    for path in paths:
        assert run(remote, "git", "show", f"live-data:{path}").stdout == "new"
    assert run(remote, "git", "show", "live-data:data/research").stdout == "result"


if __name__ == "__main__":
    unittest.main()
