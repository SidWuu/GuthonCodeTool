const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { checkRepository, publicKey, authorizationCommand, repositoryUrl, openTeamSyncTerminal } = require('../src/onboarding-team');

test('local setup needs an explicit choice and is unavailable with a team source or managed files', async t=>{
  const {setupRequirements,workspaceTeamSource}=require('../src/onboarding-team');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'nexus-team-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const standalone=setupRequirements(root);
  assert.equal(standalone.allowLocal,true);
  assert.equal(setupRequirements(root,'https://example.test/team.git').allowLocal,false);
  const window={showQuickPick:async rows=>rows.find(row=>row.local),showInputBox:async()=>undefined};
  assert.deepEqual(await workspaceTeamSource(window,undefined,false,standalone),{local:true});
  window.showQuickPick=async()=>undefined;
  assert.equal(await workspaceTeamSource(window,undefined,false,standalone),undefined);
  fs.mkdirSync(path.join(root,'.guthon'));
  fs.writeFileSync(path.join(root,'.guthon/standards-lock.json'),'{}');
  assert.equal(setupRequirements(root).allowLocal,false);
  fs.mkdirSync(path.join(root,'nexus'));
  fs.writeFileSync(path.join(root,'nexus/setup-result.json'),'{');
  assert.throws(()=>setupRequirements(root),/安装/);
});

test('terminal completion verifies the original root, installed governance, linter and Git hook',async()=>{
  const {verifyTeamSetup}=require('../src/onboarding-team');
  const root=path.resolve('development');
  const info={ok:true,initialized:true,workspaceRoot:root};
  const status={ok:true,workspaceRoot:root,installed:true,status:'ready',linter:{valid:true},gitHook:{isGitRepo:true,ready:true}};
  for(const [config,team,expected] of [[info,status,true],[{...info,workspaceRoot:root+'-other'},status,false],
    [info,{...status,gitHook:{ready:false}},false],[info,{...status,status:'conflict'},false],[info,{...status,linter:{valid:false}},false]]) {
    const commands=[];
    const result=await verifyTeamSetup(root,async command=>{commands.push(command);return command==='configuration-info'?config:team;});
    assert.equal(result,expected);
    assert.ok(commands.every(cmd=>['configuration-info','governance-status'].includes(cmd)));
  }
});

test('repository access uses an argument array and never stores command output', async () => {
  let args;
  await checkRepository('ssh://git@example.test:2222/team/guthon-team.git', async (...call) => { args = call; return { stdout: 'a'.repeat(40) + '\tHEAD\n' }; });
  assert.deepEqual(args[1], ['ls-remote', 'ssh://git@example.test:2222/team/guthon-team.git', 'HEAD']);
  assert.equal(args[2].env.GIT_TERMINAL_PROMPT, '0');
  await assert.rejects(checkRepository('https://example.test/team.git', async () => { throw new Error('private credential details'); }), error => !error.message.includes('credential details'));
  assert.throws(() => repositoryUrl('https://user:secret@example.test/repo'));
});

test('public-key assistance preserves existing keys and cannot copy private contents', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guthon-key-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const key = path.join(home, '.ssh/id_ed25519');
  fs.mkdirSync(path.dirname(key));
  fs.writeFileSync(key, 'existing private file');
  fs.writeFileSync(key + '.pub', 'ssh-ed25519 AAAA user');
  const value = await publicKey(home, async () => assert.fail('must not generate over an existing key'));
  assert.equal(value, 'ssh-ed25519 AAAA user');
  assert.equal(fs.readFileSync(key, 'utf8'), 'existing private file');
  fs.writeFileSync(key + '.pub', '-----BEGIN OPENSSH PRIVATE KEY-----');
  await assert.rejects(publicKey(home));
});

test('first-connection terminal command quotes shell metacharacters', () => {
  const command = authorizationCommand("https://example.test/team/a'b.git", 'win32');
  assert.ok(command.startsWith("& 'git' 'ls-remote'"));
  assert.ok(command.includes("a''b.git"));
  assert.ok(authorizationCommand('ssh://git@example.test:2222/repo.git', 'win32').includes("'-p' '2222' 'git@example.test'"));
});

test('team sync terminal uses the current backend and quotes the source and home', () => {
  const tool = { toolPath: '/runtime/python', toolEntry: '/dev source/guthon_tool.py', toolHome: "/dev/团队's data", env: {} };
  for (const [platform, quote] of [['darwin', "/dev/团队'\"'\"'s data"], ['win32', "/dev/团队''s data"]]) {
    let options, command;
    const window = { createTerminal: value => {
      options = value;
      return { show() {}, sendText(text) { command = text; } };
    } };
    openTeamSyncTerminal(window,tool,['--team-source','http://example.test/team.git'],platform);
    assert.equal(options.cwd,tool.toolHome);
    assert.equal(options.shellPath,platform==='win32'?'powershell.exe':'/bin/sh');
    assert.ok(command.includes(`'/dev source/guthon_tool.py' 'setup' '--home' '${quote}' '--' '--team-source'`));
  }
});
