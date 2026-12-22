<script lang="ts">
	// V1: "Save automatically". The player links a storage identity once (one scan in Verus Mobile);
	// after that Arcade writes his nightly result and attestation into it, without a scan.
	// Needs a login: the storage is linked to the VerusID you are logged in with.
	import { onDestroy, onMount } from 'svelte';
	import QRCode from 'qrcode';

	type Visibility = 'private' | 'public';
	type Status = 'open' | 'active' | 'rejected' | 'stopped' | 'failed' | 'expired';
	type Pairing = {
		requestId: string;
		status: Status;
		visibility: Visibility;
		storage: string | null;
		gift: { identityAddress: string; name: string | null } | null;
		createdAt: string;
		expiresAt: string;
		activatedAt: string | null;
		stoppedAt: string | null;
		stopReason: string | null;
		failureReason: string | null;
		deeplink?: string;
	};

	const TOKEN_KEY = 'arcade-session-token';
	const REQUEST_KEY = 'arcade-storage-request';
	let token = $state<string | null>(null);
	let loaded = $state(false);
	let current = $state<Pairing | null>(null);
	let pairing = $state<Pairing | null>(null);
	let visibility = $state<Visibility>('private');
	let qrDataUrl = $state('');
	let busy = $state(false);
	let error = $state('');
	let errorCode = $state('');
	let timer: ReturnType<typeof setTimeout> | null = null;
	let stopped = false;

	const FAILURES: Record<string, string> = {
		NO_DELEGATE_KEY: 'The storage identity does not carry the Arcade server key. Approve the request again in Verus Mobile.',
		STORAGE_AUTHORITY: 'Choose your own VerusID as revocation and recovery authority of the storage, then try again.',
		STORAGE_NOT_CONFIRMED: 'The approval was not confirmed on the chain yet. Wait a minute and tap Notify app again.',
		ONE_STORAGE: 'Link exactly one storage identity.',
		STORAGE_IN_USE: 'This storage identity is already linked to another player.',
		INVALID_SIGNATURE: 'The answer from your wallet could not be verified.'
	};

	function remember(requestId: string | null) {
		try {
			if (requestId) localStorage.setItem(REQUEST_KEY, requestId);
			else localStorage.removeItem(REQUEST_KEY);
		} catch {
			// Private mode: only this tab remembers the request.
		}
	}

	async function api(path: string, init: RequestInit = {}) {
		const response = await fetch(path, {
			...init,
			headers: { ...(init.body ? { 'content-type': 'application/json' } : {}), authorization: `Bearer ${token}` }
		});
		const body = await response.json().catch(() => ({}));
		if (!response.ok) {
			const failure = new Error(body.error?.message ?? response.statusText) as Error & { code?: string; status?: number };
			failure.code = body.error?.code;
			failure.status = response.status;
			throw failure;
		}
		return body;
	}

	function fail(caught: unknown) {
		const e = caught as Error & { code?: string; status?: number };
		if (e.status === 401) {
			token = null;
			return;
		}
		errorCode = e.code ?? '';
		error = e.message ?? String(caught);
	}

	function schedule() {
		if (timer) clearTimeout(timer);
		if (stopped || !pairing || pairing.status !== 'open') return;
		timer = setTimeout(refresh, 5000);
	}

	async function show(next: Pairing) {
		pairing = { ...pairing, ...next };
		if (next.deeplink) qrDataUrl = await QRCode.toDataURL(next.deeplink, { width: 300, margin: 1 });
		if (next.status === 'active') current = next;
		schedule();
	}

	async function refresh() {
		if (!pairing) return;
		try {
			await show(await api(`/api/v1/storage/pairings/${encodeURIComponent(pairing.requestId)}`));
		} catch (caught) {
			const e = caught as { status?: number };
			if (e.status === 404) {
				remember(null);
				pairing = null;
			} else schedule();
		}
	}

	async function start() {
		busy = true;
		error = '';
		errorCode = '';
		try {
			const made = await api('/api/v1/storage/pairings', { method: 'POST', body: JSON.stringify({ visibility }) });
			remember(made.requestId);
			pairing = null;
			await show(made);
		} catch (caught) {
			fail(caught);
		} finally {
			busy = false;
		}
	}

	async function stopSaving() {
		busy = true;
		error = '';
		try {
			await api('/api/v1/storage/stop', { method: 'POST', body: '{}' });
			current = null;
			pairing = null;
			remember(null);
		} catch (caught) {
			fail(caught);
		} finally {
			busy = false;
		}
	}

	function startOver() {
		remember(null);
		pairing = null;
		qrDataUrl = '';
		error = '';
		errorCode = '';
	}

	onMount(async () => {
		try {
			token = localStorage.getItem(TOKEN_KEY);
		} catch {
			token = null;
		}
		if (token) {
			try {
				current = (await api('/api/v1/storage/current')).pairing;
				let stored: string | null = null;
				try {
					stored = localStorage.getItem(REQUEST_KEY);
				} catch {
					stored = null;
				}
				if (stored && !current) {
					pairing = { requestId: stored } as Pairing;
					await refresh();
				}
			} catch (caught) {
				fail(caught);
			}
		}
		loaded = true;
	});

	onDestroy(() => {
		stopped = true;
		if (timer) clearTimeout(timer);
	});
</script>

<svelte:head>
	<title>Verus Arcade · Save automatically</title>
</svelte:head>

<main class="page">
	<p class="eyebrow">Your results on the chain · VRSCTEST</p>
	<h1>Save automatically</h1>
	<p class="intro">
		Link a storage identity once, with one scan in Verus Mobile. After that Arcade puts your daily result and
		attestation into it every night, without a scan and without fees for you. You keep full control: the storage
		belongs to your wallet, and you can stop at any time.
	</p>

	{#if error}
		<div class="error-box">
			<p class="error">{error}</p>
			{#if errorCode === 'NO_PRIVATE_ADDRESS'}
				<ol>
					<li>In Verus Mobile: <strong>Settings → Profile → Setup Z (Shielded Address) Seed</strong> (skip if it says complete), then restart the app.</li>
					<li><strong>Services → VerusID</strong> → tap your VerusID → <strong>Modify identity</strong> → <strong>Use this wallet's private address</strong> → approve.</li>
					<li>Wait for the confirmation (about a minute), then come back here.</li>
				</ol>
			{/if}
		</div>
	{/if}

	{#if !loaded}
		<p>Loading…</p>
	{:else if !token}
		<section class="card">
			<p>Log in with your VerusID first: the storage is linked to the identity you play with.</p>
			<a class="primary link" href="/">Log in</a>
		</section>
	{:else if current}
		<section class="card done">
			<p class="state">Saving automatically</p>
			<h2>{current.visibility === 'private' ? 'Private' : 'Public'} storage</h2>
			<p>
				Every night Arcade writes your result and attestation into <code>{current.storage}</code>.
				{current.visibility === 'private'
					? 'Only you (and whoever you give a read link) can read them.'
					: 'Anyone can read them, like the records in your own VerusID.'}
			</p>
			<p class="muted">Linked since {new Date(current.activatedAt ?? current.createdAt).toLocaleString()}.</p>
			<button class="secondary" onclick={stopSaving} disabled={busy}>Stop saving automatically</button>
			<p class="muted">
				Stopping here is enough for Arcade. To also take the server key off your storage, use Verus Mobile:
				<strong>Services → Connected apps → Remove app access</strong>. “Revoke instance” alone does not remove the key.
			</p>
		</section>
	{:else if !pairing}
		<section class="card">
			<p class="state">Before you start</p>
			<ol>
				<li>Verus Mobile with the testnet profile and <strong>Enable experimental deeplinks</strong> on.</li>
				<li>A private (z) address on your VerusID. Verus Mobile needs it to store your approval encrypted. This page tells you how if it is missing.</li>
			</ol>
		</section>
		<fieldset class="choice">
			<legend>Who may read what Arcade saves for you?</legend>
			<label class:selected={visibility === 'private'}>
				<input type="radio" name="visibility" value="private" bind:group={visibility} />
				<span>
					<strong>Only me</strong> (recommended)
					<small>Your records are encrypted. Anyone can see that something is stored, but only you can read it, or someone you give a read link. You can make it public later; public can never be made private again.</small>
				</span>
			</label>
			<label class:selected={visibility === 'public'}>
				<input type="radio" name="visibility" value="public" bind:group={visibility} />
				<span>
					<strong>Everyone</strong>
					<small>Your records are readable by anyone, like the results you put in your own VerusID today.</small>
				</span>
			</label>
		</fieldset>
		<button class="primary" onclick={start} disabled={busy}>{busy ? 'Creating QR code…' : 'Show QR code'}</button>
	{:else if pairing.status === 'open'}
		<section class="card">
			{#if qrDataUrl}
				<img class="qr" src={qrDataUrl} alt="QR code to link a storage identity" />
				{#if pairing.deeplink}<a class="deeplink" href={pairing.deeplink}>Open in Verus Mobile</a>{/if}
			{/if}
			<ol>
				<li>Scan this code with Verus Mobile (testnet profile).</li>
				<li>At <strong>Your identity</strong>, choose the VerusID you play with.</li>
				{#if pairing.gift}
					<li>Arcade offers you a storage identity as a gift{pairing.gift.name ? ` (${pairing.gift.name}.dudecoin)` : ''}: keep it as your storage. Choose your own VerusID as revocation and recovery authority.</li>
				{:else}
					<li>At <strong>Storage 1</strong>, choose an empty identity from your wallet, with your own VerusID as revocation and recovery authority.</li>
				{/if}
				<li>Approve, wait for the confirmation, then tap <strong>Notify app</strong>. If your phone's browser cannot reach this site, reload that page.</li>
			</ol>
			<p class="muted">
				{pairing.visibility === 'private' ? 'Private' : 'Public'} storage. This code is valid until
				{new Date(pairing.expiresAt).toLocaleTimeString()}. This page updates by itself.
			</p>
			<button class="text-button" onclick={startOver}>Start over</button>
		</section>
	{:else if pairing.status === 'rejected'}
		<section class="card">
			<p class="state">Not linked</p>
			<p>You declined the request in Verus Mobile. Nothing changed.</p>
			<button class="primary" onclick={startOver}>Try again</button>
		</section>
	{:else if pairing.status === 'failed'}
		<section class="card">
			<p class="state error">Not linked</p>
			<p>{FAILURES[pairing.failureReason ?? ''] ?? `The answer from your wallet was not accepted (code ${pairing.failureReason}).`}</p>
			<button class="primary" onclick={startOver}>Try again</button>
		</section>
	{:else if pairing.status === 'expired'}
		<section class="card">
			<p class="state">This code has expired</p>
			<button class="primary" onclick={startOver}>Make a new code</button>
		</section>
	{:else}
		<p>Loading…</p>
	{/if}

	<a class="back" href="/">← Back to the Arcade</a>
</main>

<style>
	:global(body) { margin: 0; background: #f3f5ef; color: #17231b; font-family: Inter, ui-sans-serif, system-ui, sans-serif; }
	.page { max-width: 40rem; margin: 0 auto; padding: 1.5rem 1rem 3rem; display: grid; gap: 0.9rem; }
	.eyebrow { margin: 0; font-size: 0.7rem; font-weight: 800; text-transform: uppercase; letter-spacing: 0.08em; color: #3f6549; }
	h1 { margin: 0; font-family: Georgia, serif; font-weight: 500; font-size: 2rem; }
	h2 { margin: 0; font-family: Georgia, serif; font-weight: 500; font-size: 1.5rem; overflow-wrap: anywhere; }
	.intro { margin: 0; color: #5c6d61; line-height: 1.55; }
	.choice { border: 0; margin: 0; padding: 0; display: grid; gap: 0.6rem; }
	.choice legend { margin-bottom: 0.4rem; font-weight: 700; }
	.choice label { display: grid; grid-template-columns: auto 1fr; gap: 0.6rem; align-items: start; padding: 0.8rem; border: 1px solid #c7d1c7; border-radius: 0.8rem; background: #f4f7f2; cursor: pointer; }
	.choice label.selected { border-color: #193d26; background: #e4ebe3; }
	.choice input { margin-top: 0.2rem; }
	.choice small { display: block; margin-top: 0.25rem; color: #5c6d61; line-height: 1.45; }
	.primary { justify-self: start; padding: 0.75rem 1.2rem; border: 0; border-radius: 0.65rem; background: #173e25; color: white; font-weight: 800; cursor: pointer; text-decoration: none; }
	.primary:disabled, .secondary:disabled { opacity: 0.6; cursor: wait; }
	.secondary { justify-self: start; padding: 0.6rem 1rem; border: 1px solid #8b2b2b; border-radius: 0.65rem; background: transparent; color: #8b2b2b; font-weight: 700; cursor: pointer; }
	.card { display: grid; gap: 0.6rem; padding: 1rem; border: 1px solid #c7d1c7; border-radius: 0.9rem; background: #f4f7f2; }
	.card.done { border-color: #193d26; }
	.card p, .card ol { margin: 0; line-height: 1.5; }
	.card ol, .error-box ol { padding-left: 1.2rem; display: grid; gap: 0.35rem; }
	.card code { overflow-wrap: anywhere; font-size: 0.75rem; }
	.state { font-size: 0.7rem; font-weight: 800; text-transform: uppercase; letter-spacing: 0.08em; color: #3f6549; }
	.qr { display: block; width: min(100%, 18rem); margin: 0 auto; border-radius: 0.8rem; }
	.deeplink { justify-self: center; color: #2e6740; font-weight: 700; }
	.muted { margin: 0; color: #6b776f; font-size: 0.8rem; }
	.text-button { justify-self: start; border: 0; background: transparent; color: #3f704c; padding: 0.3rem 0; cursor: pointer; text-decoration: underline; }
	.error-box { display: grid; gap: 0.4rem; padding: 0.8rem; border: 1px solid #d9b3b3; border-radius: 0.8rem; background: #fbf1f1; }
	.error-box p, .error-box ol { margin: 0; line-height: 1.5; }
	.error { color: #8b2b2b; }
	.back { font-size: 0.85rem; color: #356c44; }
</style>
