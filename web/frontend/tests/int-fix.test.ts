// @vitest-environment jsdom
// INT fix package: retries that may charge twice need their own confirmation.
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { TranscriptionRetry } from '../src/pages/classroom/TranscriptionRetry';

afterEach(cleanup);

describe('INT fix E2: continuing a stopped transcription', () => {
  it('retries an unknown result only after the duplicate-billing confirmation, for that reason only', () => {
    const onRetry = vi.fn();
    render(createElement(TranscriptionRetry, { reason: 'RESULT_UNKNOWN', disabled: false, onRetry }));
    const button = screen.getByRole('button', { name: '继续转写' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox'));
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    expect(onRetry).toHaveBeenCalledWith('RESULT_UNKNOWN');
    // The confirmation covers one retry: a new unknown result asks again.
    expect(button.disabled).toBe(true);
  });

  it('continues after a refusal that cannot have charged without a billing question', () => {
    const onRetry = vi.fn();
    render(createElement(TranscriptionRetry, { reason: 'QUOTA_EXCEEDED', disabled: false, onRetry }));
    expect(screen.queryByRole('checkbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '继续转写' }));
    expect(onRetry).toHaveBeenCalledWith('QUOTA_EXCEEDED');
  });
});
