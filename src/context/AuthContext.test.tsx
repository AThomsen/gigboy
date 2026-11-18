import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AuthProvider, useAuth, type User } from './AuthContext';
import type { AuthMethods } from '../lib/dataClient/types';

const h = vi.hoisted(() => ({
  session: (() => {}) as (user: unknown) => void,
  methods: (() => {}) as (methods: unknown) => void,
}));

vi.mock('../lib/offline/offlineItems', () => ({ clearOffline: vi.fn(), startOffline: vi.fn() }));
vi.mock('../lib/dataClient', () => ({
  dataClient: {
    auth: {
      getAuthMethods: () => new Promise((resolve) => { h.methods = resolve; }),
      onAuthStateChanged: (callback: (user: unknown) => void) => { h.session = callback; return () => {}; },
    },
  },
}));

function Shown() {
  const { loading, authMethods } = useAuth();
  return <p>{loading ? 'loading' : `ready, passkeys: ${authMethods.passkeys}`}</p>;
}
const methods: AuthMethods = { passwords: false, magicLinks: true, passkeys: true };

beforeEach(() => { render(<AuthProvider><Shown /></AuthProvider>); });
afterEach(cleanup);

it('opens for someone signed in without waiting for the sign-in methods', async () => {
  await act(async () => h.session({ id: 'me', email: 'me@x' } as User));
  expect(screen.getByText(/^ready/)).toBeInTheDocument();
  await act(async () => h.methods(methods));
  expect(screen.getByText('ready, passkeys: true')).toBeInTheDocument();
});

it('waits for the sign-in methods when signed out, for the login page', async () => {
  await act(async () => h.session(null));
  expect(screen.getByText('loading')).toBeInTheDocument();
  await act(async () => h.methods(methods));
  expect(screen.getByText('ready, passkeys: true')).toBeInTheDocument();
});
