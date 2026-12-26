import os
import subprocess
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "python", "dashboard"))

import remote_identity as ri  # noqa: E402


class NormalizeRemoteTests(unittest.TestCase):
    def test_five_spellings_of_one_repo_are_equal(self):
        spellings = [
            "https://github.com/Owner/Repo.git",
            "https://user@github.com/owner/repo",
            "git@github.com:owner/repo.git",
            "ssh://git@github.com/owner/repo/",
            "HTTPS://GitHub.com/OWNER/REPO",
        ]
        results = {ri.normalize_remote(s) for s in spellings}
        self.assertEqual(results, {"github.com/owner/repo"})

    def test_token_userinfo_is_stripped(self):
        self.assertEqual(
            ri.normalize_remote("https://user:secret@github.com/owner/repo.git"),
            "github.com/owner/repo",
        )

    def test_empty_and_whitespace_return_empty(self):
        self.assertEqual(ri.normalize_remote(""), "")
        self.assertEqual(ri.normalize_remote("   \n"), "")


class ReadOriginRemoteTests(unittest.TestCase):
    def test_returns_stripped_url_from_reader(self):
        def reader(args, cwd):
            self.assertEqual(args, ["remote", "get-url", "origin"])
            return "  git@github.com:owner/repo.git\n"
        self.assertEqual(ri.read_origin_remote("/some/repo", reader=reader), "git@github.com:owner/repo.git")

    def test_empty_output_returns_none(self):
        self.assertIsNone(ri.read_origin_remote("/some/repo", reader=lambda args, cwd: ""))

    def test_failing_git_returns_none(self):
        def reader(args, cwd):
            raise subprocess.CalledProcessError(2, ["git", *args])
        self.assertIsNone(ri.read_origin_remote("/some/repo", reader=reader))


if __name__ == "__main__":
    unittest.main()
