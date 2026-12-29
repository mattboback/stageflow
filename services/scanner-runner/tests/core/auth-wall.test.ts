import { type Browser, chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { detectAuthWall } from '../../src/core/auth-wall';

describe('detectAuthWall', () => {
	let browser: Browser;

	beforeAll(async () => {
		browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
	});

	afterAll(async () => {
		await browser.close();
	});

	it('ignores public subcontractor onboarding / signup forms with new-password and registration fields', async () => {
		const context = await browser.newContext();
		const page = await context.newPage();
		try {
			await page.setContent(`<!doctype html>
<html>
<body>
  <main>
    <h1>Subcontractor Partner Network</h1>
    <form id="subcontractor-onboarding">
      <input name="companyName" type="text" placeholder="Company Name">
      <input name="contactName" type="text" placeholder="Primary Contact">
      <input name="email" type="email" placeholder="Work Email">
      <input name="phone" type="tel" placeholder="Phone Number">
      <input name="password" type="password" autocomplete="new-password" placeholder="Create Password">
      <button type="submit">Submit Application</button>
    </form>
  </main>
</body>
</html>`);
			vi.spyOn(page, 'url').mockReturnValue('https://www.mnbsecurity.com/subcontractors');

			const issue = await detectAuthWall({
				page,
				requestedUrl: 'https://www.mnbsecurity.com/subcontractors',
				scannerName: 'seo',
				authConfigured: false,
				authHydrated: false
			});

			expect(issue).toBeNull();
		} finally {
			await context.close();
		}
	});

	it('ignores registration forms with password confirmation (>= 2 password fields)', async () => {
		const context = await browser.newContext();
		const page = await context.newPage();
		try {
			await page.setContent(`<!doctype html>
<html>
<body>
  <form id="register-form">
    <input name="email" type="email">
    <input name="password" type="password">
    <input name="password_confirmation" type="password">
    <button type="submit">Continue</button>
  </form>
</body>
</html>`);
			vi.spyOn(page, 'url').mockReturnValue('https://example.com/get-started');

			const issue = await detectAuthWall({
				page,
				requestedUrl: 'https://example.com/get-started',
				scannerName: 'axe',
				authConfigured: false,
				authHydrated: false
			});

			expect(issue).toBeNull();
		} finally {
			await context.close();
		}
	});

	it('ignores >= 4 data-input forms with registration field cues or >= 120 public editorial words', async () => {
		const context = await browser.newContext();
		const page = await context.newPage();
		try {
			await page.setContent(`<!doctype html>
<html>
<body>
  <form id="partner-form">
    <input name="first_name" type="text">
    <input name="organization" type="text">
    <input name="email" type="email">
    <select name="trade"><option value="electrical">Electrical</option></select>
    <input name="password" type="password">
    <button type="submit">Continue</button>
  </form>
</body>
</html>`);
			vi.spyOn(page, 'url').mockReturnValue('https://example.com/partners');

			expect(
				await detectAuthWall({
					page,
					requestedUrl: 'https://example.com/partners',
					scannerName: 'seo',
					authConfigured: false,
					authHydrated: false
				})
			).toBeNull();

			const editorialWords = Array.from({ length: 140 }, (_, idx) => `editorialword${idx}`).join(
				' '
			);
			await page.setContent(`<!doctype html>
<html>
<body>
  <main>
    <article><p>${editorialWords}</p></article>
    <form id="portal-access-request">
      <input name="email" type="email">
      <input name="department" type="text">
      <textarea name="notes"></textarea>
      <input name="password" type="password">
      <button type="submit">Submit</button>
    </form>
  </main>
</body>
</html>`);
			vi.spyOn(page, 'url').mockReturnValue('https://example.com/resources');

			expect(
				await detectAuthWall({
					page,
					requestedUrl: 'https://example.com/resources',
					scannerName: 'seo',
					authConfigured: false,
					authHydrated: false
				})
			).toBeNull();
		} finally {
			await context.close();
		}
	});

	it('ignores explicit sign up / create account / register / apply / join forms when primary submit is not sign in', async () => {
		const context = await browser.newContext();
		const page = await context.newPage();
		try {
			await page.setContent(`<!doctype html>
<html>
<body>
  <form id="quick-signup">
    <h2>Create an Account</h2>
    <input name="email" type="email">
    <input name="password" type="password">
    <button type="submit">Join Free</button>
  </form>
</body>
</html>`);
			vi.spyOn(page, 'url').mockReturnValue('https://example.com/trial');

			expect(
				await detectAuthWall({
					page,
					requestedUrl: 'https://example.com/trial',
					scannerName: 'seo',
					authConfigured: false,
					authHydrated: false
				})
			).toBeNull();
		} finally {
			await context.close();
		}
	});

	it('still detects genuine inline login walls gating a page (2-3 fields with current-password or Sign In submit)', async () => {
		const context = await browser.newContext();
		const page = await context.newPage();
		try {
			await page.setContent(`<!doctype html>
<html>
<body>
  <main>
    <h1>Sign in to Dashboard</h1>
    <form id="login-wall">
      <input name="email" type="email" autocomplete="username">
      <input name="password" type="password" autocomplete="current-password">
      <input name="remember" type="checkbox">
      <button type="submit">Sign In</button>
      <p>New user? <a href="/signup">Create account</a></p>
    </form>
  </main>
</body>
</html>`);
			vi.spyOn(page, 'url').mockReturnValue('https://app.example.com/dashboard');

			const issue = await detectAuthWall({
				page,
				requestedUrl: 'https://app.example.com/dashboard',
				scannerName: 'axe',
				authConfigured: true,
				authHydrated: true,
				authMode: 'storage_state'
			});

			expect(issue).not.toBeNull();
			expect(issue?.id).toBe('auth-wall-detected');
			expect(issue?.severity).toBe('serious');
			expect(issue?.metadata).toMatchObject({
				signals: [{ type: 'login_form', selector: '#login-wall' }],
				requested_url: 'https://app.example.com/dashboard',
				final_url: 'https://app.example.com/dashboard',
				auth_configured: true,
				auth_mode: 'storage_state'
			});
		} finally {
			await context.close();
		}
	});

	it('detects login_redirect when redirected from a protected path to /login', async () => {
		const context = await browser.newContext();
		const page = await context.newPage();
		try {
			await page.setContent(`<!doctype html>
<html>
<body>
  <form id="sso-login">
    <input name="username" type="text">
    <input name="password" type="password">
    <button type="submit">Log in</button>
  </form>
</body>
</html>`);
			vi.spyOn(page, 'url').mockReturnValue('https://app.example.com/login?next=/settings');

			const issue = await detectAuthWall({
				page,
				requestedUrl: 'https://app.example.com/settings',
				scannerName: 'seo',
				authConfigured: false,
				authHydrated: false
			});

			expect(issue?.id).toBe('auth-wall-detected');
			expect(issue?.severity).toBe('info');
			expect(issue?.metadata).toMatchObject({
				signals: [
					{
						type: 'login_redirect',
						finalUrl: 'https://app.example.com/login?next=/settings'
					},
					{
						type: 'login_form',
						selector: '#sso-login'
					}
				]
			});
		} finally {
			await context.close();
		}
	});

	it('returns null when requestedUrl is itself a login path or redirects to a non-login route without a login form', async () => {
		const context = await browser.newContext();
		const page = await context.newPage();
		try {
			await page.setContent(`<!doctype html>
<html>
<body>
  <form id="explicit-login">
    <input name="email" type="email">
    <input name="password" type="password">
    <button type="submit">Sign In</button>
  </form>
</body>
</html>`);
			vi.spyOn(page, 'url').mockReturnValue('https://app.example.com/users/sign_in');

			// Intentionally scanning the login route itself must not raise auth-wall-detected
			expect(
				await detectAuthWall({
					page,
					requestedUrl: 'https://app.example.com/users/sign_in',
					scannerName: 'axe',
					authConfigured: false,
					authHydrated: false
				})
			).toBeNull();

			// Redirecting to another non-login page with a password-only (no identity) form returns null
			await page.setContent(`<!doctype html>
<html>
<body>
  <form id="pin-unlock">
    <input name="pin" type="password">
    <button type="submit">Unlock</button>
  </form>
</body>
</html>`);
			vi.spyOn(page, 'url').mockReturnValue('https://app.example.com/workspace/home');

			expect(
				await detectAuthWall({
					page,
					requestedUrl: 'https://app.example.com/old-workspace',
					scannerName: 'axe',
					authConfigured: false,
					authHydrated: false
				})
			).toBeNull();
		} finally {
			await context.close();
		}
	});

	it('computes positional selectors for id-less forms, handles OAuth/SSO redirects, uses info severity when auth is unhydrated, and degrades safely on page errors', async () => {
		const context = await browser.newContext();
		const page = await context.newPage();
		try {
			await page.setContent(`<!doctype html>
<html>
<body>
  <form><input name="q" type="search"></form>
  <form>
    <input name="username" type="text">
    <input name="password" type="password">
    <button type="submit">Continue</button>
  </form>
</body>
</html>`);
			vi.spyOn(page, 'url').mockReturnValue('https://sso.example.com/oauth/authorize?client_id=1');

			const issue = await detectAuthWall({
				page,
				requestedUrl: 'https://app.example.com/billing',
				scannerName: 'seo',
				authConfigured: true,
				authHydrated: false,
				authMode: 'form'
			});

			expect(issue?.severity).toBe('info');
			expect(issue?.title).toBe('Authenticated scan landed on a login page');
			expect(issue?.metadata).toMatchObject({
				auth_configured: true,
				auth_mode: 'form',
				signals: [
					{
						type: 'login_redirect',
						finalUrl: 'https://sso.example.com/oauth/authorize?client_id=1'
					},
					{
						type: 'login_form',
						selector: 'form:nth-of-type(2)'
					}
				]
			});

			// Graceful fallback when page.url() and page.evaluate() throw
			const brokenPage = {
				url: vi.fn(() => {
					throw new Error('Target closed');
				}),
				evaluate: vi.fn().mockRejectedValue(new Error('Execution context destroyed'))
			} as unknown as import('playwright').Page;

			expect(
				await detectAuthWall({
					page: brokenPage,
					requestedUrl: 'https://app.example.com/billing',
					scannerName: 'seo',
					authConfigured: false,
					authHydrated: false
				})
			).toBeNull();
		} finally {
			await context.close();
		}
	});
});
