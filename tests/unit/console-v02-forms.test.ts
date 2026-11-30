import { describe, expect, it } from 'vitest';
import {
  parseOptionalMicroUsdInput,
  parseOptionalNonNegSafeIntInput,
  parsePositiveSafeIntInput,
  resolveInitialCapabilityRef,
  resolveReparentTarget,
} from '../../apps/console/src/form-utils.js';

describe('Founder Console v0.2 form validation & state helpers', () => {
  it('allows capabilityRef to be cleared to empty string after user edit without snapping back', () => {
    expect(resolveInitialCapabilityRef('', false, ['video.transcode'])).toBe('video.transcode');
    expect(resolveInitialCapabilityRef('', true, ['video.transcode'])).toBe('');
    expect(resolveInitialCapabilityRef('custom.cap', true, ['video.transcode'])).toBe('custom.cap');
    expect(resolveInitialCapabilityRef('', false, [])).toBe('');
  });

  it('rejects float, negative, and non-numeric trialBudgetCapMicroUsd strings instead of dropping them', () => {
    expect(parseOptionalMicroUsdInput('')).toEqual({ ok: true });
    expect(parseOptionalMicroUsdInput('   ')).toEqual({ ok: true });
    expect(parseOptionalMicroUsdInput('0')).toEqual({ ok: true, value: '0' });
    expect(parseOptionalMicroUsdInput('250000')).toEqual({ ok: true, value: '250000' });

    expect(parseOptionalMicroUsdInput('12.34').ok).toBe(false);
    expect(parseOptionalMicroUsdInput('-50').ok).toBe(false);
    expect(parseOptionalMicroUsdInput('100usd').ok).toBe(false);
  });

  it('validates non-negative and positive safe integers strictly', () => {
    expect(parseOptionalNonNegSafeIntInput('', 'Unknown Deps')).toEqual({ ok: true, value: 0 });
    expect(parseOptionalNonNegSafeIntInput('3', 'Unknown Deps')).toEqual({ ok: true, value: 3 });
    expect(parseOptionalNonNegSafeIntInput('1.5', 'Unknown Deps').ok).toBe(false);
    expect(parseOptionalNonNegSafeIntInput('-1', 'Unknown Deps').ok).toBe(false);

    expect(parsePositiveSafeIntInput('1', 'Service version')).toEqual({ ok: true, value: 1 });
    expect(parsePositiveSafeIntInput('0', 'Service version').ok).toBe(false);
    expect(parsePositiveSafeIntInput('1.2', 'Service version').ok).toBe(false);
  });

  it('falls back to first valid candidate parent when stored reparent target is stale', () => {
    expect(resolveReparentTarget('org-eng', ['org-eng', 'org-hr'])).toBe('org-eng');
    expect(resolveReparentTarget('org-media', ['org-eng', 'org-hr'])).toBe('org-eng');
    expect(resolveReparentTarget(undefined, ['org-hr'])).toBe('org-hr');
    expect(resolveReparentTarget('org-media', [])).toBe('');
  });
});
