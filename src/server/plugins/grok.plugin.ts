import fs from 'node:fs';
import { GrokBridge, grokAppIcon, grokAppPlaces, grokUserData } from '../grok-bridge.js';
import { firstExisting, readAppIcon } from '../services/app-assets.js';
import type { Character, PluginAbout, PluginSetup } from '../../shared/contract.js';

const IDENTITY = { id: 'grok', label: 'Grok Bot', description: 'Grok Bot desktop', priority: 42, accent: '#111111' } as const;
const STAND_IN: Character = { kind: 'image', url: '/assets/characters/grok.svg', standIn: true };

/** Found when Grok Bot's app, or the data it keeps, is on this machine. Side-effect free. */
export const about: PluginAbout = {
  ...IDENTITY,
  appIcon: config => config.grokApp ? grokAppIcon(config.grokApp) : grokAppIcon(),
  character: STAND_IN,
  detect: config => firstExisting([
    ...grokAppPlaces(config.grokApp),
    config.grokHome || grokUserData(),
  ]),
};

export const setup: PluginSetup = ({ config, registerEngine, registerAsset }) => {
  const home = config.grokHome || grokUserData();
  const bridge = new GrokBridge({ home, app: config.grokApp });
  registerAsset?.('grok-icon', () => {
    const file = grokAppIcon(config.grokApp);
    if (!file || !fs.existsSync(file)) return null;
    const icon = readAppIcon(file);
    return icon || (file.endsWith('.png') ? { type: 'image/png', data: fs.readFileSync(file) } : null);
  });
  registerEngine({
    ...IDENTITY,
    prefix: 'GB',
    iconUrl: '/api/characters/grok-icon',
    character: (): Character => { const icon = grokAppIcon(config.grokApp); return icon && fs.existsSync(icon) ? { kind: 'image', url: '/api/characters/grok-icon' } : STAND_IN; },
    skin: { stylesheet: '/skins/grok/skin.css' },
    look: { ago: 'short', userTime: true, replyTime: 'after' },
    capabilities: {
      send: true,
      interrupt: true,
      desktopInterrupt: true,
      steer: true,
      approvals: true,
      showInDesktop: true,
      models: false,
      reasoning: false,
      permissions: false,
      cwd: false,
      attachments: false,
      openFile: false,
      dictation: false,
      takesFocus: process.platform === 'win32',
    },
    coordinator: { catalog: cwd => bridge.catalog(cwd), read: id => bridge.read(id) },
    status: () => bridge.status(),
    models: () => [],
    usage: () => bridge.usage(),
    list: () => bridge.list(),
    listWaiting: () => bridge.listWaiting(),
    projects: () => bridge.projects(),
    read: id => bridge.read(id),
    create: input => bridge.create(input),
    send: (id, input) => bridge.send(id, input),
    observe: id => bridge.observe(id),
    watchSession: (id, changed) => bridge.watchSession(id, changed),
    steer: (id, input) => bridge.steer(id, input),
    interrupt: id => bridge.interrupt(id),
    decideNative: (sessionId, id, decision) => bridge.decideNative(sessionId, id, decision),
    show: id => bridge.show(id),
    blocked: id => bridge.sendBlockedReason(id),
  });
  return () => bridge.dispose();
};
