from contextlib import contextmanager
import importlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import types
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
PLUGIN = ROOT / "adapters" / "hermes"

SOURCE_ADAPTERS = ROOT / "adapters"
INSTALLED_ADAPTERS = Path("/opt/lcu/current/adapters")


# The bridges these tests start would otherwise write to the developer's real diagnostic log.
_log_env = patch.dict(os.environ, {"LCU_DIAGNOSTIC_LOG": "0"})


def setUpModule():
    _log_env.start()


def tearDownModule():
    _log_env.stop()


class FakeContext:
    def __init__(self):
        self.tools = {}
        self.hooks = {}
        self.middleware = {}
        self.sections = {}
        self.unload_callbacks = []

    def register_system_prompt_section(self, id, content, *, position="after_memory", max_chars=4000):
        # Hermes 0.21.5 contract: ids are unique and max_chars is at most 4,000.
        if id in self.sections or not 0 < max_chars <= 4000:
            raise ValueError(id)
        self.sections[id] = {"content": content, "position": position, "max_chars": max_chars}
        return object()

    def register_tool(self, *, name, toolset, schema, handler):
        self.tools[name] = {"toolset": toolset, "schema": schema, "handler": handler}
        return object()

    def on_unload(self, callback):
        self.unload_callbacks.append(callback)
        return object()

    def unload(self):
        for callback in reversed(self.unload_callbacks):
            callback()

    def register_hook(self, event, handler):
        self.hooks[event] = handler

    def register_middleware(self, kind, callback):
        self.middleware[kind] = callback
        return object()


class LegacyContext(FakeContext):
    """A Hermes without register_system_prompt_section."""

    register_system_prompt_section = None


class HermesHarnessTests(unittest.TestCase):
    def _load_plugin_module(self, module_name):
        spec = importlib.util.spec_from_file_location(module_name, PLUGIN / "__init__.py")
        plugin = importlib.util.module_from_spec(spec)
        assert spec and spec.loader
        spec.loader.exec_module(plugin)
        return plugin

    @contextmanager
    def _isolated_hermes_modules(self, modules, *, extra_sys_paths=()):
        prefixes = ("approval", "tools")
        saved = {
            name: sys.modules[name]
            for name in list(sys.modules)
            if name in prefixes or name.startswith(("approval.", "tools."))
        }
        for name in saved:
            sys.modules.pop(name, None)
        # Block ambient approval/tools packages on sys.path from leaking in: use None when no
        # submodules are provided (exercising missing-package fallback) and an empty __path__ stub
        # when submodules are mocked directly.
        stubs = {}
        for root_pkg in prefixes:
            if root_pkg not in modules and not any((Path(p) / root_pkg).is_dir() for p in extra_sys_paths):
                if any(name.startswith(f"{root_pkg}.") for name in modules):
                    pkg = types.ModuleType(root_pkg)
                    pkg.__path__ = []
                    stubs[root_pkg] = pkg
                else:
                    stubs[root_pkg] = None
        sys.modules.update(stubs)
        sys.modules.update(modules)
        added_paths = [str(p) for p in extra_sys_paths]
        sys.path[:0] = added_paths
        if added_paths:
            importlib.invalidate_caches()
        try:
            yield
        finally:
            for path in added_paths:
                if path in sys.path:
                    sys.path.remove(path)
            if added_paths:
                importlib.invalidate_caches()
            for name in list(sys.modules):
                if name in prefixes or name.startswith(("approval.", "tools.")):
                    sys.modules.pop(name, None)
            sys.modules.update(saved)

    @staticmethod
    def _native_approval_params():
        return {
            "mode": "form",
            "message": "Allow fixture?",
            "requestedSchema": {"type": "object", "properties": {}},
            "_meta": {
                "codex_approval_kind": "mcp_tool_call",
                "connector_id": "computer-use",
                "persist": ["session", "always"],
                "tool_params": {"app": "dev.lcu.fixture"},
            },
        }

    @staticmethod
    def _make_approval_context(
        module_name,
        *,
        platform="cli",
        gateway=False,
        cron=False,
        single=False,
        callback=None,
        session_key="fixture-session",
    ):
        ctx = types.ModuleType(module_name)
        ctx._get_session_platform = lambda: platform
        ctx._is_cron_approval_context = lambda: cron
        ctx._is_single_query_approval_context = lambda: single
        ctx._is_gateway_approval_context = lambda: gateway
        ctx._resolve_cli_approval_callback = lambda: callback
        ctx.get_current_session_key = lambda: session_key
        return ctx

    def load_plugin(self, home, module_name):
        plugin_dir = home / "plugins" / "lcu-cua"
        plugin_dir.mkdir(parents=True)
        shutil.copy2(PLUGIN / "__init__.py", plugin_dir / "__init__.py")
        adapter_root, node = self.make_adapter_tree(home)
        (plugin_dir / "lcu-config.json").write_text(json.dumps({
            "command": [str(node), str(adapter_root / "test/hermes-mcp-fixture.mjs")], "node": str(node),
            "bridge": str(adapter_root / "hermes/bridge.mjs"),
        }), encoding="utf-8")
        spec = importlib.util.spec_from_file_location(module_name, plugin_dir / "__init__.py")
        plugin = importlib.util.module_from_spec(spec)
        assert spec and spec.loader
        spec.loader.exec_module(plugin)
        return plugin

    def make_adapter_tree(self, home):
        """Run fixtures beside the built release dependencies; source checkouts omit node_modules."""
        installed = INSTALLED_ADAPTERS if (INSTALLED_ADAPTERS / "node_modules/@modelcontextprotocol/sdk/package.json").is_file() else SOURCE_ADAPTERS
        adapter_root = home / "adapter" / "adapters"
        (adapter_root / "hermes").mkdir(parents=True)
        (adapter_root / "test").mkdir()
        for name in ("client.mjs", "audio-files.mjs", "diagnostics.mjs", "host-guard.mjs"):
            shutil.copy2(installed / name, adapter_root / name)
        for name in ("bridge.mjs",):
            shutil.copy2(installed / "hermes" / name, adapter_root / "hermes" / name)
        shutil.copy2(SOURCE_ADAPTERS / "test" / "hermes-mcp-fixture.mjs",
                     adapter_root / "test" / "hermes-mcp-fixture.mjs")
        (adapter_root / "node_modules").symlink_to(installed / "node_modules", target_is_directory=True)
        if INSTALLED_ADAPTERS.exists():
            node = Path("/opt/lcu/current/agent-tools/node/bin/node")
        else:
            node = Path(shutil.which("node") or "")
        node = node.resolve()
        self.assertTrue(node.is_file(), f"selected Hermes test Node is missing: {node}")
        return adapter_root, node

    def test_plugin_relays_real_turn_identity_results_instructions_and_cleanup(self):
        with tempfile.TemporaryDirectory(prefix="lcu-hermes-test-") as temporary:
            home = Path(temporary)
            plugin_dir = home / "plugins" / "lcu-cua"
            plugin_dir.mkdir(parents=True)
            shutil.copy2(PLUGIN / "__init__.py", plugin_dir / "__init__.py")
            log = home / "fixture.jsonl"
            adapter_root, node = self.make_adapter_tree(home)
            config = {
                "command": [str(node), str(adapter_root / "test/hermes-mcp-fixture.mjs")],
                "node": str(node),
                "bridge": str(adapter_root / "hermes/bridge.mjs"),
            }
            (plugin_dir / "lcu-config.json").write_text(json.dumps(config), encoding="utf-8")
            spec = importlib.util.spec_from_file_location("lcu_hermes_test_plugin", plugin_dir / "__init__.py")
            plugin = importlib.util.module_from_spec(spec)
            assert spec and spec.loader
            spec.loader.exec_module(plugin)
            context = FakeContext()
            previous_log = os.environ.get("LCU_FIXTURE_LOG")
            os.environ["LCU_FIXTURE_LOG"] = str(log)
            try:
                plugin.register(context)
                self.assertEqual(set(context.tools), {"js", "js_reset"})
                self.assertEqual(context.tools["js"]["schema"]["description"], "Original JS description.")
                # Like official Codex: original instructions, once per session in the system
                # prompt; the descriptors reach the model only as the tool schemas.
                section = context.sections["0-lcu-cua.instructions"]
                self.assertEqual(section["position"], "after_memory")
                self.assertEqual(section["max_chars"], 4000)
                self.assertIsInstance(section["content"], str)
                self.assertIn("Original CUA MCP initialization instructions:\nOriginal CUA initialization guide.",
                              section["content"])
                self.assertNotIn("SKILL.md", section["content"])
                self.assertNotIn("Original JS description.", section["content"])
                # The per-turn hook only does lifecycle work and adds nothing to the user message.
                self.assertIsNone(context.hooks["pre_llm_call"](
                    session_id="hermes-session", turn_id="hermes-turn", is_first_turn=True))

                def invoke_lcu(name, params, call_id):
                    # Mirror Hermes' public tool_execution contract: the
                    # handler receives session_id/task_id, while exact turn
                    # and call IDs are present only in middleware context.
                    handler = context.tools[name]["handler"]
                    middleware = context.middleware["tool_execution"]
                    return middleware(
                        tool_name=name, args=params, original_args=params,
                        session_id="hermes-session", turn_id="hermes-turn",
                        tool_call_id=call_id,
                        next_call=lambda next_args=None: handler(
                            params if next_args is None else next_args,
                            session_id="hermes-session", task_id="hermes-task"),
                    )

                raw = invoke_lcu("js", {"code": "context"}, "hermes-call")
                result = json.loads(raw)
                self.assertEqual(result["content"], [{"type": "text", "text": "context"}])
                # A subsequent unwrapped handler call cannot reuse the
                # previous call's ContextVar identity.
                stale = context.tools["js"]["handler"](
                    {"code": "stale"}, session_id="hermes-session", task_id="hermes-task")
                self.assertTrue(json.loads(stale)["isError"])

                approvals = []
                approval_module = types.ModuleType("tools.approval_prompt")
                approval_module.prompt_dangerous_approval = lambda message, description, **kwargs: (
                    approvals.append((message, description, kwargs)) or "session")
                approval_context = types.ModuleType("tools.approval_context")
                approval_context._get_session_platform = lambda: "cli"
                approval_context._is_cron_approval_context = lambda: False
                approval_context._is_single_query_approval_context = lambda: False
                approval_context._is_gateway_approval_context = lambda: False
                approval_context._resolve_cli_approval_callback = lambda: "hermes-native-callback"
                tools_module = types.ModuleType("tools")
                tools_module.__path__ = []
                with self._isolated_hermes_modules({
                    "tools": tools_module, "tools.approval_prompt": approval_module,
                    "tools.approval_context": approval_context,
                }):
                    approval_raw = invoke_lcu("js", {"code": "approval-native"}, "approval-call")
                approval_result = json.loads(approval_raw)
                self.assertEqual(json.loads(approval_result["content"][0]["text"]), {
                    "action": "accept", "content": {}, "_meta": {"persist": "session"}})
                self.assertIn("dev.lcu.fixture", approvals[0][1])
                self.assertTrue(approvals[0][2]["allow_session"])
                self.assertTrue(approvals[0][2]["allow_permanent"])
                self.assertEqual(approvals[0][2]["approval_callback"], "hermes-native-callback")
                self.assertEqual(approvals[0][2]["title"], "Computer Use approval: dev.lcu.fixture")

                selected = {"value": "once"}
                approval_module.prompt_dangerous_approval = lambda message, description, **kwargs: (
                    approvals.append((message, description, kwargs)) or selected["value"])
                for scope, expected in (
                    ("once", {"action": "accept", "content": {}}),
                    ("always", {"action": "accept", "content": {}, "_meta": {"persist": "always"}}),
                    ("decline", {"action": "decline"}),
                    ("cancelled", {"action": "cancel"}),
                ):
                    selected["value"] = scope
                    with self._isolated_hermes_modules({
                        "tools": tools_module, "tools.approval_prompt": approval_module,
                        "tools.approval_context": approval_context,
                    }):
                        response = invoke_lcu("js", {"code": "approval-native"}, f"approval-{scope}")
                    self.assertEqual(json.loads(json.loads(response)["content"][0]["text"]), expected)
                self.assertNotIn("timeout_seconds", approvals[-1][2])

                selected["value"] = "once"
                with self._isolated_hermes_modules({
                    "tools": tools_module, "tools.approval_prompt": approval_module,
                    "tools.approval_context": approval_context,
                }):
                    origin_response = invoke_lcu("js", {"code": "approval-origin"}, "origin-approval")
                self.assertEqual(json.loads(json.loads(origin_response)["content"][0]["text"]),
                                 {"action": "accept", "content": {}})
                self.assertFalse(approvals[-1][2]["allow_session"])
                self.assertFalse(approvals[-1][2]["allow_permanent"])

                gateway_context = types.ModuleType("tools.approval_context")
                gateway_context._get_session_platform = lambda: "telegram"
                gateway_context._is_cron_approval_context = lambda: False
                gateway_context._is_single_query_approval_context = lambda: False
                gateway_context._is_gateway_approval_context = lambda: True
                gateway_context.get_current_session_key = lambda: "fixture-gateway-session"
                gateway_approval = types.ModuleType("tools.approval")
                gateway_approval._gateway_notify_cb = lambda session: (lambda data: None)
                gateway_wait = types.ModuleType("tools.approval_gateway_wait")
                gateway_data = []
                gateway_choice = {"value": "always"}
                def gateway_decision(session, notify, data, *, surface):
                    gateway_data.append((session, data, surface))
                    return {"resolved": True, "choice": gateway_choice["value"]}
                gateway_wait._await_gateway_decision = gateway_decision
                gateway_tools = types.ModuleType("tools")
                gateway_tools.__path__ = []
                native_params = {
                    "mode": "form", "message": "Allow fixture?",
                    "requestedSchema": {"type": "object", "properties": {}},
                    "_meta": {"codex_approval_kind": "mcp_tool_call", "connector_id": "computer-use",
                              "persist": ["session", "always"],
                              "tool_params": {"app": "dev.lcu.fixture"}},
                }
                with self._isolated_hermes_modules({
                    "tools": gateway_tools, "tools.approval_context": gateway_context,
                    "tools.approval": gateway_approval, "tools.approval_gateway_wait": gateway_wait,
                }):
                    self.assertEqual(plugin._present_elicitation(native_params), {
                        "action": "accept", "content": {}, "_meta": {"persist": "always"}})
                    gateway_choice["value"] = "session"
                    self.assertEqual(plugin._present_elicitation(native_params), {
                        "action": "accept", "content": {}, "_meta": {"persist": "session"}})
                    self.assertEqual(gateway_data[-1][0], "fixture-gateway-session")
                    self.assertTrue(gateway_data[-1][1]["allow_session"])
                    self.assertTrue(gateway_data[-1][1]["allow_permanent"])
                    self.assertEqual(gateway_data[-1][2], "mcp-elicitation/lcu")

                form_raw = invoke_lcu("js", {"code": "approval-form"}, "form-call")
                self.assertEqual(json.loads(json.loads(form_raw)["content"][0]["text"])["action"], "cancel")

                image_result = invoke_lcu("js", {"code": "image"}, "image-call")
                self.assertEqual(image_result["content"][1]["image_url"]["url"],
                                 "data:image/png;base64,AAECAw==")
                self.assertNotIn("AAECAw==", image_result["text_summary"])
                audio_raw = invoke_lcu("js", {"code": "audio"}, "audio-call")
                audio_text = json.loads(audio_raw)["content"][0]["text"]
                self.assertIn("Audio result (original MIME type: audio/wav) saved to ", audio_text)
                audio_path = Path(audio_text.rsplit(" ", 1)[-1])
                try:
                    self.assertEqual(audio_path.read_bytes(), b"\0\0\0")
                finally:
                    audio_dir = audio_path.parent
                    audio_path.unlink(missing_ok=True)
                    audio_dir.rmdir()
                # Non-CUA turns in concurrent sessions are admitted at pre_llm_call without
                # claiming the runtime, while an actual concurrent CUA call is refused.
                self.assertIsNone(context.hooks["pre_llm_call"](
                    session_id="concurrent-session", turn_id="other-turn"))
                blocked_raw = context.middleware["tool_execution"](
                    tool_name="js", args={"code": "blocked"}, original_args={"code": "blocked"},
                    session_id="concurrent-session", turn_id="other-turn", tool_call_id="other-call",
                    next_call=lambda next_args=None: context.tools["js"]["handler"](
                        {"code": "blocked"} if next_args is None else next_args,
                        session_id="concurrent-session", task_id="other-task"),
                )
                blocked = json.loads(blocked_raw)
                self.assertTrue(blocked["isError"])
                self.assertIn("another Hermes session still owns", blocked["content"][0]["text"])

                context.hooks["on_session_end"](session_id="hermes-session", completed=True, interrupted=False)
                self.assertIsNone(context.hooks["pre_llm_call"](session_id="cleanup-once", turn_id="cleanup-turn"))
                cleanup_raw = context.middleware["tool_execution"](
                    tool_name="js", args={"code": "cleanup-call"}, original_args={"code": "cleanup-call"},
                    session_id="cleanup-once", turn_id="cleanup-turn", tool_call_id="cleanup-call-id",
                    next_call=lambda next_args=None: context.tools["js"]["handler"](
                        {"code": "cleanup-call"} if next_args is None else next_args,
                        session_id="cleanup-once", task_id="cleanup-task"),
                )
                self.assertEqual(json.loads(cleanup_raw)["content"], [{"type": "text", "text": "cleanup-call"}])
                context.hooks["on_session_end"](session_id="cleanup-once", turn_id="cleanup-turn",
                                                completed=True, interrupted=False)
                self.assertIsNone(context.hooks["pre_llm_call"](session_id="next-session", turn_id="next-turn"))
                next_raw = context.middleware["tool_execution"](
                    tool_name="js", args={"code": "after-cleanup"}, original_args={"code": "after-cleanup"},
                    session_id="next-session", turn_id="next-turn", tool_call_id="next-call-id",
                    next_call=lambda next_args=None: context.tools["js"]["handler"](
                        {"code": "after-cleanup"} if next_args is None else next_args,
                        session_id="next-session", task_id="next-task"),
                )
                self.assertEqual(json.loads(next_raw)["content"], [{"type": "text", "text": "after-cleanup"}])
                entries = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()]
                call = next(item for item in entries if item.get("name") == "js")
                metadata = call["meta"]["x-codex-turn-metadata"]
                self.assertEqual(metadata["session_id"], "hermes-session")
                self.assertEqual(metadata["turn_id"], "hermes-turn")
                self.assertEqual(metadata["call_id"], "hermes-call")
                cleanup = next(item for item in entries if item.get("name") == "turn_ended")
                self.assertEqual(cleanup["args"]["hook_event_name"], "Stop")
                self.assertEqual(cleanup["args"]["turn_id"], "hermes-turn")
                retries = [item for item in entries if item.get("name") == "turn_ended" and
                           item["args"].get("session_id") == "cleanup-once"]
                self.assertEqual([item["args"]["hook_event_name"] for item in retries], ["Stop", "Stop"])
                self.assertEqual(retries[0]["args"]["turn_id"], "cleanup-turn")
                self.assertEqual(set(context.hooks), {"pre_llm_call", "on_session_end"})
                self.assertIn("tool_execution", context.middleware)
            finally:
                if "context" in locals():
                    context.unload()
                if previous_log is None:
                    os.environ.pop("LCU_FIXTURE_LOG", None)
                else:
                    os.environ["LCU_FIXTURE_LOG"] = previous_log

    def test_headless_contexts_cancel_approval_without_prompting(self):
        spec = importlib.util.spec_from_file_location("lcu_hermes_headless", PLUGIN / "__init__.py")
        plugin = importlib.util.module_from_spec(spec)
        assert spec and spec.loader
        spec.loader.exec_module(plugin)
        prompts = []
        approval_module = types.ModuleType("tools.approval_prompt")
        approval_module.prompt_dangerous_approval = lambda *args, **kwargs: (
            prompts.append(kwargs) or "once")
        tools_module = types.ModuleType("tools")
        tools_module.__path__ = []
        native_params = {
            "mode": "form", "message": "Allow fixture?",
            "requestedSchema": {"type": "object", "properties": {}},
            "_meta": {"codex_approval_kind": "mcp_tool_call", "connector_id": "computer-use",
                      "persist": ["session"], "tool_params": {"app": "dev.lcu.fixture"}},
        }
        cases = {
            "single query": dict(single=True, callback=None),
            "single query with callback": dict(single=True, callback="callback"),
            "cron": dict(cron=True, callback=None),
            "no callback": dict(callback=None),
            "missing helper": dict(callback="callback", omit="_is_single_query_approval_context"),
        }
        for name, case in cases.items():
            with self.subTest(name):
                approval_context = types.ModuleType("tools.approval_context")
                approval_context._get_session_platform = lambda: "cli"
                approval_context._is_cron_approval_context = lambda case=case: case.get("cron", False)
                approval_context._is_single_query_approval_context = lambda case=case: case.get("single", False)
                approval_context._is_gateway_approval_context = lambda: False
                approval_context._resolve_cli_approval_callback = lambda case=case: case["callback"]
                if "omit" in case:
                    delattr(approval_context, case["omit"])
                with self._isolated_hermes_modules({
                    "tools": tools_module, "tools.approval_prompt": approval_module,
                    "tools.approval_context": approval_context,
                }):
                    self.assertEqual(plugin._present_elicitation(native_params), {"action": "cancel"})
        self.assertEqual(prompts, [])

    def test_missing_exact_turn_identity_fails_closed(self):
        with tempfile.TemporaryDirectory(prefix="lcu-hermes-test-") as temporary:
            home = Path(temporary)
            plugin_dir = home / "plugins" / "lcu-cua"
            plugin_dir.mkdir(parents=True)
            shutil.copy2(PLUGIN / "__init__.py", plugin_dir / "__init__.py")
            adapter_root, node = self.make_adapter_tree(home)
            (plugin_dir / "lcu-config.json").write_text(json.dumps({
                "command": [str(node), str(adapter_root / "test/hermes-mcp-fixture.mjs")], "node": str(node),
                "bridge": str(adapter_root / "hermes/bridge.mjs"),
            }), encoding="utf-8")
            spec = importlib.util.spec_from_file_location("lcu_hermes_missing_context", plugin_dir / "__init__.py")
            plugin = importlib.util.module_from_spec(spec)
            assert spec and spec.loader
            spec.loader.exec_module(plugin)
            context = FakeContext()
            try:
                plugin.register(context)
                injected = context.hooks["pre_llm_call"]()
                self.assertIn("did not provide exact session and turn IDs", injected)
                raw = context.tools["js"]["handler"]({"code": "must-not-run"})
                self.assertTrue(json.loads(raw)["isError"])
            finally:
                context.unload()

    def test_without_section_api_instructions_go_to_the_first_turn_only(self):
        with tempfile.TemporaryDirectory(prefix="lcu-hermes-test-") as temporary:
            plugin = self.load_plugin(Path(temporary), "lcu_hermes_legacy")
            context = LegacyContext()
            try:
                plugin.register(context)
                self.assertEqual(context.sections, {})
                first = context.hooks["pre_llm_call"](session_id="s", turn_id="t1", is_first_turn=True)
                self.assertIn("Original CUA initialization guide.", first)
                self.assertNotIn("Original JS description.", first)
                self.assertIsNone(context.hooks["pre_llm_call"](session_id="s", turn_id="t2", is_first_turn=False))
                self.assertIsNone(context.hooks["pre_llm_call"](session_id="s", turn_id="t3"))
            finally:
                context.unload()

    def test_without_section_api_concurrent_session_still_gets_first_turn_instructions(self):
        with tempfile.TemporaryDirectory(prefix="lcu-hermes-test-") as temporary:
            plugin = self.load_plugin(Path(temporary), "lcu_hermes_legacy_concurrent")
            context = LegacyContext()
            try:
                plugin.register(context)
                self.assertIn("Original CUA initialization guide.",
                              context.hooks["pre_llm_call"](session_id="a", turn_id="a1", is_first_turn=True))
                # Session A claims the runtime by invoking js.
                raw_a = context.tools["js"]["handler"]({"code": "from-a"}, session_id="a", turn_id="a1")
                self.assertEqual(json.loads(raw_a)["content"], [{"type": "text", "text": "from-a"}])
                # Session B's first turn still receives the instructions without colliding at pre_llm_call.
                first_b = context.hooks["pre_llm_call"](session_id="b", turn_id="b1", is_first_turn=True)
                self.assertIn("Original CUA initialization guide.", first_b)
                # Calling js from B while A still owns the runtime is refused.
                refused_b = json.loads(
                    context.tools["js"]["handler"]({"code": "from-b"}, session_id="b", turn_id="b1"))
                self.assertTrue(refused_b["isError"])
                self.assertIn("another Hermes session still owns", refused_b["content"][0]["text"])
                # Once A finishes, B can acquire the runtime on its next turn without re-injecting instructions.
                context.hooks["on_session_end"](session_id="a", turn_id="a1")
                self.assertIsNone(context.hooks["pre_llm_call"](session_id="b", turn_id="b2", is_first_turn=False))
                raw_b = context.tools["js"]["handler"]({"code": "from-b-ok"}, session_id="b", turn_id="b2")
                self.assertEqual(json.loads(raw_b)["content"], [{"type": "text", "text": "from-b-ok"}])
                context.hooks["on_session_end"](session_id="b", turn_id="b2")
            finally:
                context.unload()

    def test_instructions_over_the_section_limit_are_not_truncated(self):
        with tempfile.TemporaryDirectory(prefix="lcu-hermes-test-") as temporary:
            home = Path(temporary)
            long_instructions = "Original long guide. " * 300 + "END-OF-ORIGINAL-GUIDE"
            instructions = home / "instructions.txt"
            instructions.write_text(long_instructions, encoding="utf-8")
            plugin = self.load_plugin(home, "lcu_hermes_long")
            context = FakeContext()
            try:
                with patch.dict(os.environ, {"LCU_FIXTURE_INSTRUCTIONS_FILE": str(instructions)}):
                    plugin.register(context)
                self.assertEqual(context.sections, {})
                first = context.hooks["pre_llm_call"](session_id="s", turn_id="t1", is_first_turn=True)
                self.assertIn(long_instructions, first)
                self.assertIsNone(context.hooks["pre_llm_call"](session_id="s", turn_id="t2", is_first_turn=False))
            finally:
                context.unload()

    def test_session_handoff_refuses_changed_instructions(self):
        with tempfile.TemporaryDirectory(prefix="lcu-hermes-test-") as temporary:
            home = Path(temporary)
            instructions = home / "instructions.txt"
            instructions.write_text("First original guide.", encoding="utf-8")
            plugin = self.load_plugin(home, "lcu_hermes_handoff")
            context = FakeContext()
            try:
                with patch.dict(os.environ, {"LCU_FIXTURE_INSTRUCTIONS_FILE": str(instructions)}):
                    plugin.register(context)
                    self.assertIn("First original guide.", context.sections["0-lcu-cua.instructions"]["content"])
                    self.assertIsNone(context.hooks["pre_llm_call"](session_id="a", turn_id="a1"))
                    raw_a = json.loads(context.tools["js"]["handler"]({"code": "a-ok"}, session_id="a", turn_id="a1"))
                    self.assertEqual(raw_a["content"], [{"type": "text", "text": "a-ok"}])
                    context.hooks["on_session_end"](session_id="a", turn_id="a1")
                    # Unchanged instructions: the next session reconnects on first CUA call and proceeds.
                    self.assertIsNone(context.hooks["pre_llm_call"](session_id="b", turn_id="b1"))
                    raw_b = json.loads(context.tools["js"]["handler"]({"code": "b-ok"}, session_id="b", turn_id="b1"))
                    self.assertEqual(raw_b["content"], [{"type": "text", "text": "b-ok"}])
                    context.hooks["on_session_end"](session_id="b", turn_id="b1")
                    instructions.write_text("Changed original guide.", encoding="utf-8")
                    # pre_llm_call does not trigger handoff; the CUA tool call does and refuses changed instructions.
                    self.assertIsNone(context.hooks["pre_llm_call"](session_id="c", turn_id="c1"))
                    refused_c = json.loads(
                        context.tools["js"]["handler"]({"code": "must-not-run"}, session_id="c", turn_id="c1"))
                    self.assertTrue(refused_c["isError"])
                    self.assertIn("tool descriptors or instructions changed during Hermes session handoff",
                                  refused_c["content"][0]["text"])
                    # The previous owner is refused too while the bridge holds the changed runtime.
                    self.assertIsNone(context.hooks["pre_llm_call"](session_id="b", turn_id="b2"))
                    refused_b = json.loads(
                        context.tools["js"]["handler"]({"code": "must-not-run"}, session_id="b", turn_id="b2"))
                    self.assertTrue(refused_b["isError"])
                    self.assertIn("tool descriptors or instructions changed during Hermes session handoff",
                                  refused_b["content"][0]["text"])
                    # A reconnect that passes the check admits calls again.
                    instructions.write_text("First original guide.", encoding="utf-8")
                    self.assertIsNone(context.hooks["pre_llm_call"](session_id="b", turn_id="b3"))
                    recovered = json.loads(
                        context.tools["js"]["handler"]({"code": "b-recovered"}, session_id="b", turn_id="b3"))
                    self.assertEqual(recovered["content"], [{"type": "text", "text": "b-recovered"}])
            finally:
                context.unload()

    def test_failed_handoff_reconnect_keeps_the_runtime_blocked(self):
        with tempfile.TemporaryDirectory(prefix="lcu-hermes-test-") as temporary:
            home = Path(temporary)
            instructions = home / "instructions.txt"
            instructions.write_text("First original guide.", encoding="utf-8")
            plugin = self.load_plugin(home, "lcu_hermes_failed_handoff")
            context = FakeContext()
            try:
                with patch.dict(os.environ, {"LCU_FIXTURE_INSTRUCTIONS_FILE": str(instructions)}):
                    plugin.register(context)
                    self.assertIsNone(context.hooks["pre_llm_call"](session_id="a", turn_id="a1"))
                    raw_a = json.loads(context.tools["js"]["handler"]({"code": "a-ok"}, session_id="a", turn_id="a1"))
                    self.assertEqual(raw_a["content"], [{"type": "text", "text": "a-ok"}])
                    context.hooks["on_session_end"](session_id="a", turn_id="a1")
                    # The fixture cannot start without its instructions file, so the reconnect fails.
                    instructions.unlink()
                    self.assertIsNone(context.hooks["pre_llm_call"](session_id="b", turn_id="b1"))
                    refused_b = json.loads(
                        context.tools["js"]["handler"]({"code": "must-not-run"}, session_id="b", turn_id="b1"))
                    self.assertTrue(refused_b["isError"])
                    self.assertIn("could not reconnect the original runtime", refused_b["content"][0]["text"])
                    # The next session retries the reconnect instead of being admitted to no runtime.
                    self.assertIsNone(context.hooks["pre_llm_call"](session_id="c", turn_id="c1"))
                    refused_c = json.loads(
                        context.tools["js"]["handler"]({"code": "must-not-run"}, session_id="c", turn_id="c1"))
                    self.assertTrue(refused_c["isError"])
                    self.assertIn("could not reconnect the original runtime", refused_c["content"][0]["text"])
                    instructions.write_text("First original guide.", encoding="utf-8")
                    self.assertIsNone(context.hooks["pre_llm_call"](session_id="c", turn_id="c2"))
                    recovered = json.loads(
                        context.tools["js"]["handler"]({"code": "c-ok"}, session_id="c", turn_id="c2"))
                    self.assertEqual(recovered["content"], [{"type": "text", "text": "c-ok"}])
            finally:
                context.unload()

    def test_bridge_and_cleanup_output_stay_off_the_hermes_terminal(self):
        """The Hermes CLI draws its TUI on the plugin process's stderr: nothing from LCU may land there."""
        with tempfile.TemporaryDirectory(prefix="lcu-hermes-stderr-") as temporary:
            home = Path(temporary)
            plugin_dir = home / "plugins" / "lcu-cua"
            plugin_dir.mkdir(parents=True)
            shutil.copy2(PLUGIN / "__init__.py", plugin_dir / "__init__.py")
            adapter_root, node = self.make_adapter_tree(home)
            (plugin_dir / "lcu-config.json").write_text(json.dumps({
                "command": [str(node), str(adapter_root / "test/hermes-mcp-fixture.mjs")], "node": str(node),
                "bridge": str(adapter_root / "hermes/bridge.mjs"),
            }), encoding="utf-8")
            # Every Node process (the bridge and the original fixture) first writes 2 MB to stderr
            # with blocking writes, so a pipe nobody drains would hang registration.
            flood = home / "flood.mjs"
            flood.write_text(
                "import { writeSync } from 'node:fs';\n"
                "const line = 'LCU-FLOOD-TEXT ' + 'x'.repeat(200) + '\\n';\n"
                "for (let i = 0; i < 10000; i++) writeSync(2, line);\n", encoding="utf-8")
            script = (
                "import importlib.util, json, logging, sys\n"
                f"sys.path.insert(0, {str(ROOT / 'tests')!r})\n"
                "from test_hermes_harness import FakeContext\n"
                "if len(sys.argv) > 1:\n"
                "    logging.basicConfig(filename=sys.argv[1], level=logging.INFO)\n"
                "spec = importlib.util.spec_from_file_location("
                f"'lcu_hermes_stderr', {str(plugin_dir / '__init__.py')!r})\n"
                "plugin = importlib.util.module_from_spec(spec)\n"
                "spec.loader.exec_module(plugin)\n"
                "context = FakeContext()\n"
                "plugin.register(context)\n"
                "context.hooks['pre_llm_call'](session_id='cleanup-once', turn_id='turn-1')\n"
                "context.tools['js']['handler']({'code': 'init'}, session_id='cleanup-once', turn_id='turn-1')\n"
                "context.hooks['on_session_end'](session_id='cleanup-once', turn_id='turn-1')\n"
                "context.hooks['pre_llm_call'](session_id='cleanup-once', turn_id='turn-2')\n"
                "retried = json.loads(context.tools['js']['handler']({'code': 'retry'}, session_id='cleanup-once', turn_id='turn-2'))\n"
                "context.unload()\n"
                "print(json.dumps({'retried': not retried.get('isError')}))\n"
            )
            env = {**os.environ, "LCU_DIAGNOSTIC_LOG": "0",
                   "NODE_OPTIONS": f"--import={flood.as_uri()}"}
            hermes_log = home / "hermes.log"
            for arguments in ([], [str(hermes_log)]):
                with self.subTest(logging_configured=bool(arguments)):
                    run = subprocess.run([sys.executable, "-c", script, *arguments], env=env, cwd=home,
                                         capture_output=True, text=True, timeout=60)
                    self.assertEqual(run.returncode, 0, run.stderr[-2000:])
                    self.assertEqual(run.stderr, "")
                    self.assertEqual(json.loads(run.stdout), {"retried": True})
            logged = hermes_log.read_text(encoding="utf-8")
            self.assertIn("LCU original turn cleanup failed for a Hermes session", logged)
            # The bridge's own stderr reaches Hermes' log, bounded per bridge.
            self.assertIn("LCU bridge: LCU-FLOOD-TEXT", logged)
            self.assertEqual(logged.count("LCU bridge:"), 200)  # BRIDGE_STDERR_LINES

    def test_hermes_1_0_gateway_api_server_and_cli_approvals(self):
        plugin = self._load_plugin_module("lcu_hermes_1_0")
        native_params = self._native_approval_params()

        for surface_name, platform, is_gateway, session_key in (
            ("gateway", "telegram", True, "fixture-telegram-session"),
            ("api_server", "api_server", False, "fixture-api-session"),
        ):
            recorded = []
            decision_state = {"value": {"resolved": True, "choice": "always"}}
            approval_ctx = self._make_approval_context(
                "approval.context", platform=platform, gateway=is_gateway, session_key=session_key
            )
            approval_gate = types.ModuleType("approval.gate")
            approval_gate._gateway_notify_cb = lambda session: (lambda data: None)
            approval_gateway_wait = types.ModuleType("approval.gateway_wait")

            def await_decision(session, notify, data, *, surface):
                recorded.append((session, notify, data, surface))
                return dict(decision_state["value"])

            approval_gateway_wait._await_gateway_decision = await_decision

            modules = {
                "approval.context": approval_ctx,
                "approval.gate": approval_gate,
                "approval.gateway_wait": approval_gateway_wait,
            }
            cases = (
                ({"resolved": True, "choice": "always"},
                 {"action": "accept", "content": {}, "_meta": {"persist": "always"}}),
                ({"resolved": True, "choice": "session"},
                 {"action": "accept", "content": {}, "_meta": {"persist": "session"}}),
                ({"resolved": True, "choice": "once"},
                 {"action": "accept", "content": {}}),
                ({"resolved": True, "choice": "deny"},
                 {"action": "decline"}),
                ({"resolved": True, "choice": "decline"},
                 {"action": "decline"}),
                ({"resolved": True, "cancelled": True, "choice": "once"},
                 {"action": "cancel"}),
                ({"resolved": False, "choice": "once"},
                 {"action": "cancel"}),
                ({"resolved": True, "notify_failed": True, "choice": "once"},
                 {"action": "cancel"}),
            )
            with self._isolated_hermes_modules(modules):
                for decision, expected in cases:
                    with self.subTest(surface=surface_name, decision=decision):
                        decision_state["value"] = decision
                        self.assertEqual(plugin._present_elicitation(native_params), expected)
                        last_session, last_notify, last_data, last_surface = recorded[-1]
                        self.assertEqual(last_session, session_key)
                        self.assertTrue(callable(last_notify))
                        self.assertEqual(last_surface, "mcp-elicitation/lcu")
                        self.assertEqual(last_data["command"], "Allow fixture?")
                        self.assertIn("dev.lcu.fixture", last_data["description"])
                        self.assertEqual(last_data["pattern_key"], "mcp_elicitation")
                        self.assertEqual(last_data["pattern_keys"], ["mcp_elicitation"])
                        self.assertTrue(last_data["allow_session"])
                        self.assertTrue(last_data["allow_permanent"])

        cli_calls = []
        cli_choice = {"value": "once"}
        interrupted = {"value": False}
        cli_ctx = self._make_approval_context("approval.context", platform="cli", callback="hermes-1-0-cli-cb")
        cli_prompt = types.ModuleType("approval.prompt")
        cli_prompt.prompt_dangerous_approval = lambda message, description, **kwargs: (
            cli_calls.append((message, description, kwargs)) or cli_choice["value"]
        )
        tools_context = types.ModuleType("tools.context")
        tools_context.is_interrupted = lambda: interrupted["value"]

        cli_cases = (
            ("once", False, {"action": "accept", "content": {}}),
            ("session", False, {"action": "accept", "content": {}, "_meta": {"persist": "session"}}),
            ("always", False, {"action": "accept", "content": {}, "_meta": {"persist": "always"}}),
            ("decline", False, {"action": "decline"}),
            ("deny", False, {"action": "decline"}),
            ("deny", True, {"action": "cancel"}),
        )
        with self._isolated_hermes_modules({
            "approval.context": cli_ctx,
            "approval.prompt": cli_prompt,
            "tools.context": tools_context,
        }):
            for choice, is_int, expected in cli_cases:
                with self.subTest(surface="cli", choice=choice, interrupted=is_int):
                    cli_choice["value"] = choice
                    interrupted["value"] = is_int
                    self.assertEqual(plugin._present_elicitation(native_params), expected)
                    self.assertEqual(cli_calls[-1][2]["approval_callback"], "hermes-1-0-cli-cb")

    def test_hermes_1_0_2_mixed_compat_layout_uses_approval_gateway_wait(self):
        plugin = self._load_plugin_module("lcu_hermes_1_0_2_compat")
        native_params = self._native_approval_params()

        for surface_name, platform, is_gateway, session_key in (
            ("gateway", "telegram", True, "compat-telegram"),
            ("api_server", "api_server", False, "compat-api"),
        ):
            recorded = []
            compat_ctx = self._make_approval_context(
                "tools.approval_context", platform=platform, gateway=is_gateway, session_key=session_key
            )
            compat_gate = types.ModuleType("tools.approval")
            compat_gate._gateway_notify_cb = lambda session: (lambda data: None)
            compat_prompt = types.ModuleType("tools.approval_prompt")
            compat_prompt.prompt_dangerous_approval = lambda *args, **kwargs: "once"
            compat_interrupt = types.ModuleType("tools.interrupt")
            compat_interrupt.is_interrupted = lambda: False
            approval_gateway_wait = types.ModuleType("approval.gateway_wait")

            def await_decision(session, notify, data, *, surface):
                recorded.append((session, data, surface))
                return {"resolved": True, "choice": "session"}

            approval_gateway_wait._await_gateway_decision = await_decision

            # Matches Hermes v1.0.2 compat/moves.py: tools.approval_gateway_wait is absent.
            with self._isolated_hermes_modules({
                "tools.approval_context": compat_ctx,
                "tools.approval": compat_gate,
                "tools.approval_prompt": compat_prompt,
                "tools.interrupt": compat_interrupt,
                "approval.gateway_wait": approval_gateway_wait,
            }):
                with self.subTest(surface=surface_name):
                    self.assertEqual(
                        plugin._present_elicitation(native_params),
                        {"action": "accept", "content": {}, "_meta": {"persist": "session"}},
                    )
                    self.assertEqual(recorded[-1][0], session_key)
                    self.assertEqual(recorded[-1][2], "mcp-elicitation/lcu")

    def test_missing_gateway_wait_fails_closed_on_both_paths(self):
        plugin = self._load_plugin_module("lcu_hermes_missing_gateway_wait")
        native_params = self._native_approval_params()
        approval_ctx = self._make_approval_context(
            "approval.context", platform="telegram", gateway=True, session_key="missing-wait-session"
        )
        approval_gate = types.ModuleType("approval.gate")
        approval_gate._gateway_notify_cb = lambda session: (lambda data: None)

        with self._isolated_hermes_modules({
            "approval.context": approval_ctx,
            "approval.gate": approval_gate,
        }):
            with self.assertRaises(ModuleNotFoundError):
                plugin._approval_choice(
                    "Allow fixture?", "desc", title="title", allow_session=True, allow_permanent=True
                )
            self.assertEqual(plugin._present_elicitation(native_params), {"action": "cancel"})

    def test_broken_transitive_import_does_not_fall_back(self):
        plugin = self._load_plugin_module("lcu_hermes_transitive_import")
        native_params = self._native_approval_params()
        approval_ctx = self._make_approval_context(
            "approval.context", platform="telegram", gateway=True, session_key="broken-dep-session"
        )
        approval_gate = types.ModuleType("approval.gate")
        approval_gate._gateway_notify_cb = lambda session: (lambda data: None)
        legacy_wait_called = []
        legacy_gateway_wait = types.ModuleType("tools.approval_gateway_wait")
        legacy_gateway_wait._await_gateway_decision = lambda *args, **kwargs: (
            legacy_wait_called.append((args, kwargs)) or {"resolved": True, "choice": "once"}
        )

        with tempfile.TemporaryDirectory(prefix="lcu-hermes-broken-dep-") as temporary:
            pkg_dir = Path(temporary) / "approval"
            pkg_dir.mkdir()
            (pkg_dir / "__init__.py").write_text("", encoding="utf-8")
            (pkg_dir / "gateway_wait.py").write_text("import missing_dep\n", encoding="utf-8")
            with self._isolated_hermes_modules(
                {
                    "approval.context": approval_ctx,
                    "approval.gate": approval_gate,
                    "tools.approval_gateway_wait": legacy_gateway_wait,
                },
                extra_sys_paths=[temporary],
            ):
                with self.assertRaises(ModuleNotFoundError) as exc_ctx:
                    plugin._approval_choice(
                        "Allow fixture?", "desc", title="title", allow_session=True, allow_permanent=True
                    )
                self.assertEqual(exc_ctx.exception.name, "missing_dep")
                self.assertEqual(plugin._present_elicitation(native_params), {"action": "cancel"})
                self.assertEqual(legacy_wait_called, [])

    def test_tools_context_without_is_interrupted_falls_back_to_tools_interrupt(self):
        plugin = self._load_plugin_module("lcu_hermes_interrupt_fallback")
        native_params = self._native_approval_params()
        approval_ctx = self._make_approval_context(
            "approval.context", platform="cli", callback="cli-cb"
        )
        approval_prompt = types.ModuleType("approval.prompt")
        approval_prompt.prompt_dangerous_approval = lambda *args, **kwargs: "deny"
        tools_context = types.ModuleType("tools.context")
        tools_interrupt = types.ModuleType("tools.interrupt")
        interrupted = {"value": True}
        tools_interrupt.is_interrupted = lambda: interrupted["value"]

        with self._isolated_hermes_modules({
            "approval.context": approval_ctx,
            "approval.prompt": approval_prompt,
            "tools.context": tools_context,
            "tools.interrupt": tools_interrupt,
        }):
            self.assertEqual(plugin._present_elicitation(native_params), {"action": "cancel"})
            interrupted["value"] = False
            self.assertEqual(plugin._present_elicitation(native_params), {"action": "decline"})

    def test_non_cua_sessions_do_not_claim_or_block_during_active_cua_call(self):
        with tempfile.TemporaryDirectory(prefix="lcu-hermes-test-") as temporary:
            home = Path(temporary)
            log = home / "fixture.jsonl"
            plugin = self.load_plugin(home, "lcu_hermes_lazy_acquire")
            context = FakeContext()
            previous_log = os.environ.get("LCU_FIXTURE_LOG")
            os.environ["LCU_FIXTURE_LOG"] = str(log)
            try:
                plugin.register(context)
                # Multiple non-CUA sessions run turns and end without claiming the runtime or sending turn_ended.
                self.assertIsNone(context.hooks["pre_llm_call"](session_id="chat-1", turn_id="t1"))
                self.assertIsNone(context.hooks["pre_llm_call"](session_id="chat-2", turn_id="t1"))
                context.hooks["on_session_end"](session_id="chat-1", turn_id="t1")
                context.hooks["on_session_end"](session_id="chat-2", turn_id="t1")
                self.assertFalse(log.exists())

                # Unprepared tool call fails closed.
                unprepared = json.loads(
                    context.tools["js"]["handler"]({"code": "nope"}, session_id="unprepared", turn_id="u1"))
                self.assertTrue(unprepared["isError"])
                self.assertIn("did not receive the original runtime instructions", unprepared["content"][0]["text"])

                # Session A starts a CUA call that blocks in an approval prompt.
                self.assertIsNone(context.hooks["pre_llm_call"](session_id="cua-a", turn_id="a1"))
                approval_entered = threading.Event()
                approval_release = threading.Event()

                approval_ctx = self._make_approval_context(
                    "approval.context", platform="cli", callback="blocking-cb"
                )
                approval_prompt = types.ModuleType("approval.prompt")
                released_by_test = []

                def blocking_prompt(*args, **kwargs):
                    approval_entered.set()
                    released_by_test.append(approval_release.wait(timeout=10))
                    return "once"

                approval_prompt.prompt_dangerous_approval = blocking_prompt
                result_holder = {}

                def run_a():
                    with self._isolated_hermes_modules({
                        "approval.context": approval_ctx,
                        "approval.prompt": approval_prompt,
                    }):
                        result_holder["raw"] = context.tools["js"]["handler"](
                            {"code": "approval-native"}, session_id="cua-a", turn_id="a1"
                        )

                worker = threading.Thread(target=run_a)
                worker.start()
                self.assertTrue(approval_entered.wait(timeout=10))
                try:
                    # While A is blocked in an approval prompt, an unrelated non-CUA session
                    # can still run pre_llm_call and on_session_end without blocking or colliding.
                    self.assertIsNone(context.hooks["pre_llm_call"](session_id="chat-b", turn_id="b1"))
                    # A concurrent CUA call from B fails fast instead of deadlocking behind A's prompt.
                    concurrent_b = json.loads(
                        context.tools["js"]["handler"]({"code": "from-b"}, session_id="chat-b", turn_id="b1")
                    )
                    self.assertTrue(concurrent_b["isError"])
                    self.assertIn("another Hermes session still owns", concurrent_b["content"][0]["text"])
                    context.hooks["on_session_end"](session_id="chat-b", turn_id="b1")
                    # The checks above returned while A's approval was still pending.
                    self.assertTrue(worker.is_alive())
                finally:
                    approval_release.set()
                    worker.join(timeout=10)

                self.assertFalse(worker.is_alive())
                self.assertEqual(released_by_test, [True])
                res_a = json.loads(result_holder["raw"])
                self.assertEqual(json.loads(res_a["content"][0]["text"]), {"action": "accept", "content": {}})

                # No turn_ended was emitted for non-CUA sessions chat-1, chat-2, or chat-b.
                context.hooks["on_session_end"](session_id="cua-a", turn_id="a1")
                entries = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()]
                turn_ended_sessions = [
                    item["args"].get("session_id") for item in entries if item.get("name") == "turn_ended"
                ]
                self.assertEqual(turn_ended_sessions, ["cua-a"])
            finally:
                context.unload()
                if previous_log is None:
                    os.environ.pop("LCU_FIXTURE_LOG", None)
                else:
                    os.environ["LCU_FIXTURE_LOG"] = previous_log

    def _hold_reconnect(self, plugin):
        """Patch the bridge so its next connect waits until the returned gate is set."""
        gate, entered = threading.Event(), threading.Event()
        original = plugin.Bridge.request

        def request(bridge, kind, **values):
            if kind == "connect":
                entered.set()
                gate.wait(timeout=10)
            return original(bridge, kind, **values)
        return patch.object(plugin.Bridge, "request", request), gate, entered

    def _start_js(self, context, code, session_id, turn_id, results):
        def run():
            results[code] = json.loads(context.tools["js"]["handler"](
                {"code": code}, session_id=session_id, turn_id=turn_id))
        worker = threading.Thread(target=run)
        worker.start()
        return worker

    def test_parallel_calls_of_the_acquiring_turn_wait_for_its_handoff(self):
        with tempfile.TemporaryDirectory(prefix="lcu-hermes-test-") as temporary:
            plugin = self.load_plugin(Path(temporary), "lcu_hermes_parallel_handoff")
            context = FakeContext()
            try:
                plugin.register(context)
                context.hooks["pre_llm_call"](session_id="a", turn_id="a1")
                context.tools["js"]["handler"]({"code": "a"}, session_id="a", turn_id="a1")
                context.hooks["on_session_end"](session_id="a", turn_id="a1")
                context.hooks["pre_llm_call"](session_id="b", turn_id="b1")
                context.hooks["pre_llm_call"](session_id="c", turn_id="c1")
                held, gate, entered = self._hold_reconnect(plugin)
                results = {}
                with held:
                    first = self._start_js(context, "b-first", "b", "b1", results)
                    self.assertTrue(entered.wait(timeout=10))
                    second = self._start_js(context, "b-second", "b", "b1", results)
                    # Another session is refused at once instead of waiting for the handoff.
                    competing = json.loads(context.tools["js"]["handler"](
                        {"code": "c"}, session_id="c", turn_id="c1"))
                    self.assertIn("another Hermes session still owns", competing["content"][0]["text"])
                    gate.set()
                    first.join(timeout=10)
                    second.join(timeout=10)
                self.assertEqual(results["b-first"]["content"], [{"type": "text", "text": "b-first"}])
                self.assertEqual(results["b-second"]["content"], [{"type": "text", "text": "b-second"}])
            finally:
                context.unload()

    def test_turn_ended_during_handoff_does_not_keep_the_runtime(self):
        with tempfile.TemporaryDirectory(prefix="lcu-hermes-test-") as temporary:
            plugin = self.load_plugin(Path(temporary), "lcu_hermes_end_during_handoff")
            context = FakeContext()
            try:
                plugin.register(context)
                context.hooks["pre_llm_call"](session_id="a", turn_id="a1")
                context.tools["js"]["handler"]({"code": "a"}, session_id="a", turn_id="a1")
                context.hooks["on_session_end"](session_id="a", turn_id="a1")
                context.hooks["pre_llm_call"](session_id="b", turn_id="b1")
                held, gate, entered = self._hold_reconnect(plugin)
                results = {}
                with held:
                    call = self._start_js(context, "b-late", "b", "b1", results)
                    self.assertTrue(entered.wait(timeout=10))
                    context.hooks["on_session_end"](session_id="b", turn_id="b1", interrupted=True)
                    gate.set()
                    call.join(timeout=10)
                self.assertIn("already ended", results["b-late"]["content"][0]["text"])
                context.hooks["pre_llm_call"](session_id="c", turn_id="c1")
                later = json.loads(context.tools["js"]["handler"]({"code": "c"}, session_id="c", turn_id="c1"))
                self.assertEqual(later["content"], [{"type": "text", "text": "c"}])
            finally:
                context.unload()


if __name__ == "__main__":
    unittest.main()
