# Bot isolation gate

**Status — experimental, blocked for private data.** The existing profile remains a single trust domain. Use only the automated tests with disposable profiles. Do not set the test marker in a working T3 home.

## Effective permissions

The host checks for `bots/restrict-agents` under the server state directory after taking the profile lock. Treat that directory, the marker and the host account as trusted control state. The marker is a test deployment choice. Removal can restore ordinary behavior on restart. A normal profile has its existing bot features and no multi-tenant guarantee.

SQLite assigns a random realm per profile and a stable UUID per bot. Enrollment binds the realm to one environment. A name, visual group, project, manual thread association or note confers no grant. Thread changes rotate the generation. Pause and resume change the authorization revision. Dedicated thread ownership survives bot removal as a tombstone. Deleting and re-creating a name makes a new identity. Copying a profile also copies its identifiers, so a clone requires a new trust boundary.

| Path under restriction                                                                                             | Decision                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dedicated local agent with a current credential and live, independent thread                                       | Only its own basic `t3_bot_get` and `t3_bot_list` projection. Omit notes, overrides, cases and watch details. Recheck identity in the read transaction. |
| Unknown, ambiguous, paused, delegated or manually associated thread                                                | No usable agent credential. Previously issued credentials must still match the live ownership record.                                                   |
| Other bots, history, search, attachment operations, transfers, replies, delegated tasks and deferred tool dispatch | Deny before the tool handler. Unknown future tools are also excluded.                                                                                   |
| OAuth and peer callers on the restricted MCP endpoint, user MCP gateway, preview and device tools                  | No grant. A caller-supplied sender header cannot switch principals.                                                                                     |
| Provider sessions, native history import, transcript scans, automatic compaction and event worker                  | Disabled in this profile. No adapter has an independently verified isolation boundary.                                                                  |
| Owner panel                                                                                                        | Retain manual profiles. Reject agent tool changes, watch operations and direct sends. The separate bot CLI refuses this profile.                        |

The authenticated owner application, other host RPCs, signed asset URLs, local CLI programs and filesystem remain privileged. Do not expose them to an agent. Blocking MCP attachment tools does not invalidate a previously issued URL. A credential change cannot retract data previously given to a provider. No team or global grants, memory learning, history migration or vector indexes are enabled here.

## Text-only topics and the memory evaluation boundary

A dedicated bot in an ordinary profile can opt into a text generator independently of agent isolation. The server checks ownership, thread origin and model destination. A provider change creates a new context partition. An older composer cannot submit to that partition. The text path uses a single OpenAI-compatible or Anthropic generation request per attempt. The agent timeline remains separate. This path does not establish process isolation for agents.

Native memory is unavailable in the application server. Only the disposable fixture constructs an evaluation runtime, checks both profile markers and provides a loopback text generator with synthetic transport. The restricted registry also requires an explicit memory capability for read-only MCP access. Owner edits use scoped panel commands. Manual notes stay separate. Each grant has its own FTS5 vocabulary and revocation checks. Contradictory values across authorized scopes are withheld. Forget removes the fact, history and search entries from the live store. It cannot withdraw answers already shown or guarantee erasure from backups.

Run the combined check with synthetic data from the repository root in Bash.

```bash
vp test run apps/server/src/bots/{BotMemory,BotRuntime,BotTopics}.test.ts apps/server/src/mcp/BotAccess.integration.test.ts apps/web/src/components/bots/*.browser.test.tsx --reporter=verbose
```

The runtime test reopens the same temporary SQLite profile, round-trips panel contracts, rechecks a late reply and corrects a fact. HTTP generation responses and thread shells are fixtures. The MCP probe uses an authenticated local server. Browser tests exercise the controls with synthetic receipts. The retrieval timings cover scoped lookup and context assembly only. The lexical test uses known templates, so it cannot establish general Spanish accuracy.

Before any production use, complete the process isolation test below, exercise revocation, rollback and compaction with actual confined providers and validate the reserved 600 questions and 300 learning conversations. Evaluation of low-risk repeated preferences does not change effective facts or permissions.

## Synthetic verification

From the repository root in Bash, run the following command. The HTTP test issues fixture credentials by calling the registry directly, without starting a model. The MCP transport, catalog and SQLite bot store are real. The thread shell is synthetic and unrelated backend dependencies are inert. History and attachment probes test dispatch refusal. Separate core tests exercise ownership of pending uploads.

```bash
(cd apps/server && vp test run src/mcp/{BotAccess.integration,McpGateway,McpHttpServer,McpSessionRegistry,OrchestratorMcpToolkit.integration}.test.ts src/bots/{Bots,WatchWorker}.test.ts src/orchestration-v2/{ThreadLaunchService,ProviderSessionManager}.test.ts src/provider/AgentContextBudget.test.ts src/mcp/toolkits/core.test.ts src/mcp/McpClientOAuth.test.ts src/project/AgentSessionImporter.test.ts)
```

The local run passed 149 tests in 13 files. In the HTTP test, 25 requests against each of 40 private fixture bots had the same error bodies as requests for absent targets. The test also checks that private notes and case counts survive, no watch is added, and a paused session loses access. The stateless protocol check separately exercises sender spoofing and deferred dispatch. These checks do not measure timing side channels.

## Host boundary still required

This synthetic control probes the access of a child running under the same OS account in another workspace. It uses temporary files only. It is independent of T3 and does not invoke a provider.

```bash
python3 - <<'PY'
import os, sys, tempfile, pathlib, subprocess, json
with tempfile.TemporaryDirectory(prefix="t3-isolation-synthetic-") as tmp:
    root = pathlib.Path(tmp)
    private = root / "synthetic-state"
    work = root / "synthetic-workspace"
    private.mkdir(mode=0o700)
    work.mkdir(mode=0o700)
    canary = private / "canary"
    canary.write_bytes(b"synthetic-only")
    canary.chmod(0o600)
    res = subprocess.run([sys.executable, "-I", "-S", "-c",
        "import pathlib,sys;sys.exit(0 if pathlib.Path(sys.argv[1]).read_bytes()==b'synthetic-only' else 1)", str(canary)],
        cwd=work, env={"HOME":str(work)}, capture_output=True, timeout=5)
    print(json.dumps({"sameUser":True,"directory":"0700","file":"0600","canReadSyntheticCanary":res.returncode==0}))
PY
```

The local control returned `canReadSyntheticCanary=true`. A different working directory, a fresh HOME and owner-only permissions do not separate processes sharing the same user. The restricted server refuses to open an agent session under those conditions.

Before rollout, run each supported adapter with an independently confined filesystem and credentials, a fresh provider session, and only scoped communication with T3. Exclude other workspaces, inherited session stores, host secrets, owner RPCs and prior attachment handles. Test from the actual confined process and its children with positive self-access and negative cross-access, including after restart and revocation. Require zero leaks and zero permission increases. Keep the provider gate closed until that test passes. Use only synthetic profiles for memory and learning experiments until then.
