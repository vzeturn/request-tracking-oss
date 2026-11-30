import unittest

import worker_launch as wl


class WorkerLaunchTest(unittest.TestCase):
    def test_argv_has_no_remote_control(self):
        argv = wl.worker_argv("/c", "RT-1 X", "claude-opus-5-5", "high", "do it")
        self.assertNotIn("--remote-control", argv)
        self.assertEqual(
            argv,
            [
                "/c",
                "--name",
                "RT-1 X",
                "--model",
                "claude-opus-5-5",
                "--effort",
                "high",
                "do it",
            ],
        )

    def test_env_turns_code_mode_on_and_drops_inherited_markers(self):
        env = wl.worker_env(
            {"PATH": "/bin", "CLAUDECODE": "1", "CLAUDE_CODE_CHILD_SESSION": "1"}
        )
        self.assertEqual(env["CLAUDE_CODE_EXPERIMENTAL_CODE_MODE"], "1")
        self.assertNotIn("CLAUDECODE", env)
        self.assertNotIn("CLAUDE_CODE_CHILD_SESSION", env)
        self.assertEqual(env["PATH"], "/bin")

    def test_env_switch_off(self):
        env = wl.worker_env({"RT_WATCH_CODE_MODE": "0"})
        self.assertEqual(env["CLAUDE_CODE_EXPERIMENTAL_CODE_MODE"], "0")
        self.assertFalse(wl.code_mode_on({"RT_WATCH_CODE_MODE": "0"}))

    def test_f6_env_only_when_on(self):
        import os, tempfile
        from unittest import mock

        with (
            tempfile.TemporaryDirectory() as d,
            mock.patch.dict(os.environ, {"RT_WATCH_ISOLATION_DIR": d}),
        ):
            self.assertNotIn("RT_PORT_BASE", wl.worker_env({}, 5))
            env = wl.worker_env({"RT_WATCH_ORCA_F6": "1"}, 5)
            self.assertIn("RT_PORT_BASE", env)
            self.assertEqual(env["RT_SCRATCH_DB"], "rt_scratch_5")

    def test_prompt_replies_once_each(self):
        answered: set[str] = set()
        trust = b"Quick safety check ... trust this folder\x1b[0m Enter to confirm"
        self.assertEqual(wl.prompt_reply(trust, answered), wl.TRUST_REPLY)
        self.assertIsNone(wl.prompt_reply(trust, answered))
        code = b"No, start without it\r\n Yes, turn on \x1b[1mCode Mode\x1b[0m"
        self.assertEqual(wl.prompt_reply(code, answered), wl.CODE_MODE_REPLY)
        self.assertIsNone(wl.prompt_reply(code, answered))

    def test_ordinary_output_gets_no_keys(self):
        self.assertIsNone(wl.prompt_reply(b"Ran 1 shell command DONE", set()))


if __name__ == "__main__":
    unittest.main()
