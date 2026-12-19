# MiniMax Code CLI verification

Tested with MiniMax Code 0.8.9 on macOS arm64, a temporary home and workspace, and a loopback OpenAI-compatible test provider. The provider scripted tool calls to make the tests reproducible without model credentials. The CLI, MCP client, command hooks and adapter were real. The first series used `adapters/test/mcp-fixture.mjs` as the upstream service.

| Exercise | Observed result |
| --- | --- |
| Direct tool call with `mcode exec --no-ptc` | Only `js` and `js_reset` from LCU were listed. The first result contained the fixture instructions. The call and normal Stop had matching session and turn IDs. |
| Default programmatic tool calling | Calling `tools["mcp__lcu__js"]` inside `run_code` returned the test value and ended with Stop. |
| Two simultaneous CLI processes | Distinct session and turn IDs. Each Stop matched its own tool call. |
| SIGINT during a delayed call | CLI exit 130 and an Interrupt for the active turn. |
| Run timeout during a delayed call | CLI exit 6 and an Interrupt for the active turn. |
| Native application approval request before the macOS dialog was added | The CLI did not show a usable form. The upstream received cancel. No app permission was changed. |

For local regression coverage, run `node --test tests/node/harness_setup.test.mjs` and, after `npm ci --prefix adapters --ignore-scripts`, `node --test adapters/test/mcode.test.mjs`. The adapter tests exercise the real stdio and hook paths against the repository fixture, including an explicit decline from a form-capable test client.

These checks do not establish model quality, interactive terminal authorization, the MiniMax desktop app, or browser control.

## Isolated graphical desktop

The desktop test used a disposable Linux arm64 container with networking disabled, Xvfb, Openbox and the two GTK windows from `tests/fixture.py`. The thin bundle used the repository-pinned ChatGPT Linux package 26.915.31945 supplied separately. No personal desktop was used.

1. The macOS MCode CLI and this relay ran against the installed Linux LCU process over stdio through `docker exec -i`. A loopback test provider requested window discovery, selected the window titled `LCU Target`, read the accessibility tree and used the returned field and button IDs to enter and save `MiniMax café ✓`. Both the saved label and the independent `Target.txt` file contained that value. There was no `Other.txt`.
2. Inside the container, the default Linux launcher reported no XFCE desktop, as expected for Openbox. Running `lcu setup --agent mcode --session direct --no-chrome --cross-turn off --yes` twice produced identical hashes for both JSON files. A Node MCP SDK client invoked the installed server and command hooks from those files under the test display environment. It saved `MCode second Δ` and sent Stop. This checks the packaged Linux registration separately from the macOS CLI.

The Linux CLI itself and macOS native desktop actions remain unverified. The repository's full offline suite stopped at its loopback-only interface assertion. Docker Desktop exposed extra down tunnel interfaces even with `--network none`. The separate desktop checks above used that network mode and no non-loopback interface was up.

## macOS application approval fallback

The macOS arm64 archive built with both Swift helpers. The archive checksum and ad-hoc code signatures verified. With an isolated home, MiniMax Code 0.8.9 and the fixture issuing native app requests, an instrumented build of the same AppKit dialog exercised the controls in-process without global input. It used a local app icon and did not inspect or operate that app.

- Allow once returned acceptance with no persistence metadata on repeated requests. Allow this conversation returned only the session scope.
- Decline, Return and keypad Enter returned decline. Escape and Command-W returned cancel. The session option was absent when the runtime offered no session scope.
- With the fixture SDK's default 60-second elicitation deadline, the CLI reported a timeout and the helper stopped early. With the upstream fixture deadline extended to 135 seconds and mouse input disabled for the test, the unmodified 110-second dialog timer returned cancel. The earliest caller deadline can still end a request sooner.
- The relay tests cover cancellation while a prompt is open, a late affirmative response, an unavailable helper, unsupported scopes, an explicit client decline and a non-app request. They also check that a dead socket does not block a restarted relay and that two live relays cannot both receive a binding.

The tests verify what the adapter sends to the runtime. They do not grant a real application permission or establish how a particular installed runtime stores and expires it.
