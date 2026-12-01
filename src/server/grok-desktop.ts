// Sends through the Grok Bot desktop app itself (macOS Accessibility / Windows UI Automation),
// so the desktop's own process runs the turn and the message shows there as the person's own.
// Steps: src/server/native/grok-desktop.swift and grok-desktop.cs; control names:
// src/server/native/profiles/grok.json.
import { DesktopAutomation, NOT_TRUSTED, type AutomationOptions, type DesktopFlags, type HelperResult } from './core/desktop-automation.js';
import type { NewPick } from '../shared/contract.js';

/** A session as the desktop's sidebar knows it: its title, and its agent id. */
export interface DesktopSession { title: string; localId?: string }

class GrokDesktop extends DesktopAutomation {
  constructor(options: Partial<AutomationOptions> = {}) { super({ engine: 'grok', label: 'Grok Bot', ...options }); }
  localId(session: DesktopSession): string { return session.localId || ''; }
  send(session: DesktopSession, text: string, settings?: DesktopFlags): Promise<HelperResult> {
    return this.run(['send', session.title, this.localId(session)], { input: text, settings });
  }
  create(folder: string, text: string, settings?: DesktopFlags, expect: readonly NewPick[] = []): Promise<HelperResult> {
    return this.run(['new', folder || '-', ...expect.flatMap(item => [String(item.control), String(item.option)])], { input: text, settings });
  }
  steer(session: DesktopSession, text: string, settings?: DesktopFlags): Promise<HelperResult> {
    return this.run(['send', session.title, this.localId(session), 'steer'], { input: text, settings });
  }
  sendNow(session: DesktopSession): Promise<HelperResult> {
    return this.run(['send-now', session.title, this.localId(session)], { timeout: 30000 });
  }
  answer(session: DesktopSession, question: string, option: string | null): Promise<HelperResult> {
    return this.run(['answer', session.title, this.localId(session), question, ...(option == null ? [] : [option])], { timeout: 30000 });
  }
  stop(session: DesktopSession): Promise<HelperResult> {
    return this.run(['stop', session.title, this.localId(session)], { timeout: 30000 });
  }
}

export { GrokDesktop, NOT_TRUSTED };
