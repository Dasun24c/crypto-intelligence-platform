import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { expect, test } from '@playwright/test';
import { SECRET_FILE, submitSignIn } from '../support/session.ts';
import { freshTotp } from '../support/totp.ts';
import { ADMIN, DEV_PASSWORD } from '../support/users.ts';

// The test admin's TOTP secret: the same file as the shared sign-in helper's (E2E_ADMIN_TOTP_FILE names
// another for a second stack on this computer), so a run on one stack never overwrites another's.

test('an admin must use TOTP, then manages users and verifies the audit chain', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('E-mail').fill(ADMIN);
  await page.getByLabel('Password').fill(DEV_PASSWORD);
  await submitSignIn(page);

  let secret: string;
  const setUp = page.getByRole('button', { name: 'Set up authenticator' });
  const codeField = page.getByLabel(/code/i);
  await expect(setUp.or(codeField)).toBeVisible();
  if (await setUp.isVisible()) {
    await setUp.click();
    secret = (await page.getByLabel('Setup key').innerText()).replace(/\s/g, '');
    mkdirSync(typeof SECRET_FILE === 'string' ? dirname(SECRET_FILE) : new URL('.', SECRET_FILE), {
      recursive: true,
    });
    writeFileSync(SECRET_FILE, secret);
  } else {
    secret = readFileSync(SECRET_FILE, 'utf8').trim();
  }
  await page.getByLabel(/code/i).fill(await freshTotp(secret));
  await page.getByRole('button', { name: 'Verify' }).click();
  await expect(page.getByRole('heading', { name: 'Command Center' })).toBeVisible();

  // Instrument administration lists every instrument, enabled or not, with its switches.
  await page.getByRole('link', { name: 'Instruments' }).click();
  await expect(page.getByRole('heading', { name: 'Instruments' })).toBeVisible();
  await expect(page.getByRole('switch', { name: /^Enabled: / }).first()).toBeVisible();

  // Create a user; the change is audited.
  await page.getByRole('link', { name: 'Users' }).click();
  await page.getByRole('button', { name: 'New user' }).click();
  const email = `e2e-${Date.now()}@cip.test`;
  await page.getByLabel('E-mail').fill(email);
  await page.getByLabel('Display name').fill('E2E Person');
  await page.getByLabel('Initial password').fill('an e2e initial passphrase');
  await page.getByRole('button', { name: 'Create user' }).click();
  await expect(page.getByText(email)).toBeVisible();

  await page.getByRole('link', { name: 'Audit log' }).click();
  await expect(page.getByRole('cell', { name: 'user.created' }).first()).toBeVisible();
  await expect(page.getByRole('cell', { name: 'auth.login.succeeded' }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Verify chain' }).click();
  await expect(page.getByText('Hash chain intact')).toBeVisible();
});
