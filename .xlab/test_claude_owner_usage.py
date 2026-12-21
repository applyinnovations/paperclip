"""Run the private owner client with a synthetic local SDK and no credentials."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


SDK = """
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
export function query({prompt, options}) {
  assert.equal(typeof prompt, 'object');
  const first = prompt.next();
  let pending = true;
  first.then(({done}) => { pending = false; if (!done) process.exitCode = 43; });
  assert.ok(!options.persistSession);
  assert.ok(!options.env.ANTHROPIC_API_KEY);
  assert.ok(!process.env.CLAUDE_CONFIG_DIR);
  assert.deepEqual(options.tools, []);
  assert.deepEqual(options.settingSources, []);
  assert.deepEqual(options.mcpServers, {});
  assert.ok(options.strictMcpConfig && options.settings.disableAllHooks);
  assert.equal(options.extraArgs['safe-mode'], null);
  assert.deepEqual(readdirSync(options.cwd), []);
  assert.ok(options.pathToClaudeCodeExecutable.endsWith('/claude'));
  console.error('private SDK diagnostic');
  options.stderr('private child diagnostic');
  console.log('private account');
  return {
    async initializationResult() { return {account:{apiProvider:'firstParty',email:'private@example.test'}}; },
    async usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET(args) {
      await new Promise(resolve => setImmediate(resolve));
      assert.ok(pending);
      assert.deepEqual(args, {skipBehaviors:true});
      return {subscription_type:'max', rate_limits_available:true, session:{ignored:'private'},
              rate_limits:{five_hour:{utilization:0}, seven_day:{utilization:0.37, resets_at:'2027-01-15T08:10:00Z'},
                           seven_day_opus:{utilization:32}, extra_usage:{ignored:'private'}}};
    },
    close() { if (!pending) process.exitCode = 45; },
  };
}
"""


class OwnerUsage(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        self.script = root / "claude_owner_usage.mjs"
        shutil.copyfile(Path(__file__).with_name(self.script.name), self.script)
        self.module = root / "node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs"
        platform = {"Linux": "linux", "Darwin": "darwin"}[os.uname().sysname]
        arch = {"x86_64": "x64", "arm64": "arm64", "aarch64": "arm64"}[os.uname().machine]
        for name in ["claude-agent-sdk", f"claude-agent-sdk-{platform}-{arch}"]:
            package = self.module.parent.parent / name
            package.mkdir(parents=True)
            (package / "package.json").write_text(json.dumps({"name": "@anthropic-ai/" + name, "version": "0.3.328"}))
        (package / "claude").write_text("not executable")

    def read(self, sdk=SDK, flag="--read"):
        self.module.write_text("Date.now = () => 1800000000000;\n" + sdk)
        result = subprocess.run([shutil.which("node"), str(self.script), flag], capture_output=True,
                                text=True, env={"ANTHROPIC_API_KEY": "private", "CLAUDE_CONFIG_DIR": "private"},
                                stdin=subprocess.DEVNULL, timeout=5)
        self.assertNotIn("private", result.stdout + result.stderr)
        return result

    def test_read_isolated_no_prompt_no_scaled_percentages(self):
        result = self.read()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, "")
        self.assertEqual(json.loads(result.stdout), {
            "observedAt": 1800000000, "source": "claude_sdk_usage",
            "rate_limits": {"five_hour": {"used_percentage": 0},
                            "seven_day": {"used_percentage": 0.37, "resets_at": 1800000600}},
        })

    def test_unsupported_or_invalid_never_sends_raw_diagnostics(self):
        for sdk in [SDK.replace("available:true", "available:false"),
                    SDK.replace("firstParty", "bedrock").replace("assert.ok(pending)", "process.exit(50)"),
                    SDK.replace("utilization:0}", "utilization:null}").replace("0.37", "110"),
                    SDK.replace("utilization:0}", "utilization:null}").replace("2027", "2026"),
                    SDK.replace("usage_EXPERIMENTAL", "gone"),
                    "throw Error('private')"]:
            with self.subTest(variant=sdk[:16]):
                result = self.read(sdk)
                self.assertIn(result.returncode, (1, 3))
                self.assertEqual(result.stdout, "")
        self.assertEqual(self.read(flag="--no").returncode, 2)
        (self.module.parent / "package.json").write_text("{}")
        self.assertEqual(self.read().returncode, 1)

    def test_bound_reader_rejects_a_new_identity_and_never_overwrites_the_owner(self):
        self.assertNotEqual(self.read(flag="--read-bound").returncode, 0)
        self.assertEqual(self.read(flag="--bind-owner").returncode, 0)
        pin = self.script.parent / ".owner-profile"
        self.assertEqual(pin.stat().st_mode & 0o777, 0o600)
        self.assertRegex(pin.read_text(), r"^[a-f0-9]{64}$")
        self.assertEqual(self.read(flag="--read-bound").returncode, 0)
        other = SDK.replace("private@", "private2@")
        self.assertEqual(self.read(other, "--read-bound").returncode, 3)
        self.assertNotEqual(self.read(other, "--bind-owner").returncode, 0)
        self.assertEqual(self.read(flag="--read-bound").returncode, 0)
