// SPDX-License-Identifier: MIT OR Apache-2.0
// Run in Scriptable on iOS. An Apple Shortcut can pass a command as its text parameter.
const credential = 'torflix.remote.v1';
const actions = { playPause: 'Play / pause', play: 'Play', pause: 'Pause', rewind10: 'Back 10 seconds', forward10: 'Forward 10 seconds', volumeDown: 'Lower volume', volumeUp: 'Raise volume', audioTracks: 'Audio tracks', subtitles: 'Subtitles', browse: 'Browse', up: 'Up', down: 'Down', left: 'Left', right: 'Right', select: 'Select', back: 'Back' };

async function post(host, route, key, body) {
  const request = new Request(host + route);
  request.method = 'POST';
  request.timeoutInterval = 7;
  request.onRedirect = () => null;
  if (key) request.headers = { Authorization: 'Bearer ' + key };
  if (body) {
    request.headers = { 'Content-Type': 'application/json' };
    request.body = JSON.stringify(body);
  }
  const response = await request.loadJSON();
  if (request.response.statusCode === 401 && Keychain.contains(credential)) Keychain.remove(credential);
  if (request.response.statusCode !== 200) throw new Error(response.error || 'The player could not complete the request.');
  return response;
}

async function run() {
  let connection = Keychain.contains(credential) ? JSON.parse(Keychain.get(credential)) : null;
  let command = args.shortcutParameter;
  if (!connection || command === 'pair') {
    const prompt = new Alert();
    prompt.title = 'Pair with Torflix';
    prompt.message = 'On the player, open Settings → Phone remote and get a new code.';
    prompt.addTextField('Player address from Settings', connection?.host || 'http://');
    prompt.addTextField('Six-digit code');
    prompt.addAction('Pair');
    prompt.addCancelAction('Cancel');
    if (await prompt.presentAlert() < 0) return;
    const host = prompt.textFieldValue(0).trim().replace(/\/+$/, '');
    const code = prompt.textFieldValue(1).trim();
    if (!/^http:\/\/\d{1,3}(\.\d{1,3}){3}:\d{1,5}$/.test(host) || !/^\d{6}$/.test(code)) throw new Error('Enter the address and six-digit code shown on the player.');
    const { token } = await post(host, '/api/pair', null, { code });
    connection = { host, token };
    Keychain.set(credential, JSON.stringify(connection));
    if (command === 'pair') return;
  }
  if (!command) {
    const menu = new Alert();
    menu.title = 'Torflix Remote';
    for (const label of Object.values(actions)) menu.addAction(label);
    menu.addCancelAction('Cancel');
    const choice = await menu.presentSheet();
    if (choice < 0) return;
    command = Object.keys(actions)[choice];
  }
  if (!Object.prototype.hasOwnProperty.call(actions, command)) throw new Error('Unknown Torflix action.');
  await post(connection.host, '/api/command/' + command, connection.token);
  Script.setShortcutOutput(actions[command]);
}

await run();
Script.complete();
