// Options: connect to the server (login), settings, disconnect.

const $ = (id) => document.getElementById(id);
const send = async (msg) => {
  const res = await chrome.runtime.sendMessage(msg);
  if (res?.error) throw new Error(res.error);
  return res;
};

async function render() {
  const { configured, config } = await send({ type: 'summary' });
  $('login-section').hidden = configured;
  $('account-section').hidden = !configured;
  $('settings-section').hidden = !configured;
  const form = $('login-form');
  if (!configured) {
    form.server.value ||= config.server;
    form.username.value ||= config.username;
    form.deviceName.value ||= config.deviceName || defaultDeviceName();
    return;
  }
  $('account').textContent = `${config.username} at ${config.server} as “${config.deviceName}”.`;
  const settings = $('settings-form');
  for (const name of ['includePinned', 'lazy', 'captureClosed', 'paused']) settings[name].checked = config[name];
}

function defaultDeviceName() {
  const platform = navigator.userAgentData?.platform || navigator.platform || '';
  return `Chrome on ${platform.replace(/^Win.*/, 'Windows').replace(/^Mac.*/, 'macOS').replace(/^Linux.*/, 'Linux') || 'desktop'}`;
}

// Eye button next to a password input: shows or hides the typed password.
function passwordReveal(form) {
  const input = form.password;
  const button = form.querySelector('.reveal');
  const set = (shown) => {
    input.type = shown ? 'text' : 'password';
    button.setAttribute('aria-pressed', String(shown));
    button.title = shown ? 'Hide password' : 'Show password';
  };
  button.addEventListener('click', () => { set(input.type === 'password'); input.focus(); });
  return () => set(false);
}

const hidePassword = passwordReveal($('login-form'));

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  $('login-error').textContent = '';
  try {
    await send({ type: 'login', server: f.server.value, username: f.username.value, password: f.password.value, deviceName: f.deviceName.value });
    f.password.value = '';
    hidePassword();
    render();
  } catch (err) {
    $('login-error').textContent = err.message;
  }
});

$('settings-form').addEventListener('change', async (e) => {
  await send({ type: 'settings', settings: { [e.target.name]: e.target.checked } });
  $('settings-saved').textContent = 'Saved.';
  setTimeout(() => { $('settings-saved').textContent = ''; }, 2000);
});

$('logout').addEventListener('click', async () => {
  await send({ type: 'logout' });
  render();
});

render();
