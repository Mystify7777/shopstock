import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { useState, useEffect } from 'react';
import WorkspaceGate from './WorkspaceGate.jsx';
import { AppProvider, useAppContext } from '../contexts/AppContext.jsx';
import { WORKSPACE_PHASE, OWNER_UNKNOWN_REASON, FAILURE_REASON } from '../workspace/workspaceManager.js';

function fakeManager(initial) {
  let state = { phase: WORKSPACE_PHASE.IDLE, ownerId: null, workspace: null, reason: null, error: null, ...initial };
  const listeners = new Set();
  return {
    getState: () => state,
    subscribe: vi.fn((l) => (listeners.add(l), () => listeners.delete(l))),
    sync: vi.fn(async () => {}),
    set(next) {
      state = { phase: WORKSPACE_PHASE.IDLE, ownerId: null, workspace: null, reason: null, error: null, ...next };
      listeners.forEach((l) => l(state));
    },
    listenerCount: () => listeners.size,
  };
}
const workspaceFor = (ownerId) => ({ ownerId, services: { productService: { owner: ownerId }, syncStatus: { owner: ownerId } } });

function renderGate(manager, child, parentExtras = {}) {
  const authManager = { restoreSession: vi.fn(async () => {}) };
  const utils = render(
    <AppProvider services={{ authManager, apiClient: {}, workspaceManager: manager, ...parentExtras }}>
      <WorkspaceGate>{child}</WorkspaceGate>
    </AppProvider>
  );
  return { ...utils, authManager };
}

function Probe({ onMount }) {
  const ctx = useAppContext();
  const [count, setCount] = useState(0);
  useEffect(() => { onMount?.(ctx.productService.owner); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div>
      <p data-testid="owner">{ctx.productService.owner}</p>
      <p data-testid="has-auth">{String(Boolean(ctx.authManager))}</p>
      <button type="button" onClick={() => setCount((c) => c + 1)}>bump {count}</button>
    </div>
  );
}

describe('WorkspaceGate', () => {
  it('asks the manager to sync on mount, and stops listening on unmount', () => {
    const manager = fakeManager();
    const { unmount } = renderGate(manager, <Probe />);
    expect(manager.sync).toHaveBeenCalledTimes(1);
    expect(manager.listenerCount()).toBe(1);
    unmount();
    expect(manager.listenerCount()).toBe(0);
  });

  it.each([WORKSPACE_PHASE.IDLE, WORKSPACE_PHASE.OPENING])('shows a status line and no children while %s', (phase) => {
    renderGate(fakeManager({ phase }), <Probe />);
    expect(screen.getByRole('status')).toHaveTextContent('Opening your shop');
    expect(screen.queryByTestId('owner')).not.toBeInTheDocument();
  });

  it('ready: renders the children with the workspace\'s services layered over the device ones', () => {
    renderGate(fakeManager({ phase: WORKSPACE_PHASE.READY, ownerId: 'owner-a', workspace: workspaceFor('owner-a') }), <Probe />);
    expect(screen.getByTestId('owner')).toHaveTextContent('owner-a');
    expect(screen.getByTestId('has-auth')).toHaveTextContent('true');
  });

  it('a different owner REMOUNTS the screens: no state from the previous account survives', async () => {
    const mounts = [];
    const manager = fakeManager({ phase: WORKSPACE_PHASE.READY, ownerId: 'owner-a', workspace: workspaceFor('owner-a') });
    renderGate(manager, <Probe onMount={(o) => mounts.push(o)} />);
    fireEvent.click(screen.getByRole('button', { name: 'bump 0' }));
    expect(screen.getByRole('button', { name: 'bump 1' })).toBeInTheDocument();
    act(() => manager.set({ phase: WORKSPACE_PHASE.READY, ownerId: 'owner-b', workspace: workspaceFor('owner-b') }));
    expect(screen.getByTestId('owner')).toHaveTextContent('owner-b');
    expect(screen.getByRole('button', { name: 'bump 0' })).toBeInTheDocument(); // state reset
    expect(mounts).toEqual(['owner-a', 'owner-b']);
  });

  it('while the next owner opens, the previous owner\'s screens are gone, not left showing', () => {
    const manager = fakeManager({ phase: WORKSPACE_PHASE.READY, ownerId: 'owner-a', workspace: workspaceFor('owner-a') });
    renderGate(manager, <Probe />);
    act(() => manager.set({ phase: WORKSPACE_PHASE.OPENING, ownerId: 'owner-b' }));
    expect(screen.queryByTestId('owner')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Opening your shop');
  });

  it('a session stored by an older version: asks to connect once, says the data is safe, and offers a retry', async () => {
    const manager = fakeManager({ phase: WORKSPACE_PHASE.OWNER_UNKNOWN, reason: OWNER_UNKNOWN_REASON.NOT_STORED_YET });
    const { authManager } = renderGate(manager, <Probe />);
    expect(screen.getByRole('status')).toHaveTextContent('Connect to the internet once to finish updating ShopStock');
    expect(screen.getByRole('status')).toHaveTextContent('safe on this device');
    expect(screen.queryByTestId('owner')).not.toBeInTheDocument();
    manager.sync.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(manager.sync).toHaveBeenCalledTimes(1));
    expect(authManager.restoreSession).toHaveBeenCalledTimes(1); // the online refresh is what learns the owner
  });

  it('retry still syncs when the refresh fails (still offline)', async () => {
    const manager = fakeManager({ phase: WORKSPACE_PHASE.OWNER_UNKNOWN, reason: OWNER_UNKNOWN_REASON.NOT_STORED_YET });
    const { authManager } = renderGate(manager, <Probe />);
    authManager.restoreSession.mockRejectedValue(new Error('offline'));
    manager.sync.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(manager.sync).toHaveBeenCalledTimes(1));
  });

  it('a token that names no shop: a different message, no children', () => {
    renderGate(fakeManager({ phase: WORKSPACE_PHASE.OWNER_UNKNOWN, reason: OWNER_UNKNOWN_REASON.TOKEN_WITHOUT_OWNER }), <Probe />);
    expect(screen.getByRole('status')).toHaveTextContent('Sign out and sign in again');
    expect(screen.queryByTestId('owner')).not.toBeInTheDocument();
  });

  it('failed: an alert in plain words and a retry that syncs again', async () => {
    const manager = fakeManager({ phase: WORKSPACE_PHASE.FAILED, ownerId: 'owner-a', error: new Error('IndexedDB blocked') });
    renderGate(manager, <Probe />);
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent("We couldn't open your shop data on this device.");
    expect(alert).not.toHaveTextContent('IndexedDB'); // no raw error text
    manager.sync.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(manager.sync).toHaveBeenCalledTimes(1));
  });

  it('a close that failed says so, and does not claim the shop data could not be opened', async () => {
    const manager = fakeManager({ phase: WORKSPACE_PHASE.FAILED, ownerId: 'owner-a', reason: FAILURE_REASON.CLOSE_FAILED, error: new Error('x') });
    renderGate(manager, <Probe />);
    expect(screen.getByRole('alert')).toHaveTextContent("couldn't finish closing the previous account's data");
    expect(screen.getByRole('alert')).not.toHaveTextContent("couldn't open your shop data");
    manager.sync.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(manager.sync).toHaveBeenCalledTimes(1));
  });

  it('while the previous account is closing, its screens are not shown', () => {
    const manager = fakeManager({ phase: WORKSPACE_PHASE.READY, ownerId: 'owner-a', workspace: workspaceFor('owner-a') });
    renderGate(manager, <Probe />);
    act(() => manager.set({ phase: WORKSPACE_PHASE.CLOSING, ownerId: 'owner-a' }));
    expect(screen.queryByTestId('owner')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toBeInTheDocument();
  });

  it('moves on by itself when the manager reports ready', () => {
    const manager = fakeManager({ phase: WORKSPACE_PHASE.OPENING, ownerId: 'owner-a' });
    renderGate(manager, <Probe />);
    expect(screen.queryByTestId('owner')).not.toBeInTheDocument();
    act(() => manager.set({ phase: WORKSPACE_PHASE.READY, ownerId: 'owner-a', workspace: workspaceFor('owner-a') }));
    expect(screen.getByTestId('owner')).toHaveTextContent('owner-a');
  });
});
