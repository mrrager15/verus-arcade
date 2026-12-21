<script lang="ts">
	// Fase 9-B: "kies je naam". Een speler zonder VerusID vraagt via Verus Mobile een
	// gratis naam (`naam.VRSCTEST@`); Arcade registreert die na goedkeuring.
	// Geen login: wie nog geen ID heeft, kan niet inloggen.
	import { onDestroy, onMount } from 'svelte';
	import QRCode from 'qrcode';

	type Recovery = 'self' | 'arcade';
	type Status = 'open' | 'requested' | 'approved' | 'committed' | 'registered' | 'complete' | 'failed' | 'expired';
	type NameRequest = {
		requestId: string;
		status: Status;
		recovery: Recovery;
		expiresAtMs: number;
		walletUri: string | null;
		name: string | null;
		fullyQualifiedName: string | null;
		identityAddress: string | null;
		commitmentTxid: string | null;
		registrationTxid: string | null;
		error: string | null;
	};

	const STORAGE_KEY = 'arcade-name-request';
	let recovery = $state<Recovery>('self');
	let request = $state<NameRequest | null>(null);
	let qrDataUrl = $state('');
	let busy = $state(false);
	let error = $state('');
	let timer: ReturnType<typeof setTimeout> | null = null;
	let stopped = false;

	const finished = $derived(request !== null && ['complete', 'failed', 'expired'].includes(request.status));

	function remember(requestId: string | null) {
		try {
			if (requestId) localStorage.setItem(STORAGE_KEY, requestId);
			else localStorage.removeItem(STORAGE_KEY);
		} catch {
			// Privémodus: dan onthoudt alleen deze tab de aanvraag.
		}
	}

	function schedule() {
		if (timer) clearTimeout(timer);
		if (stopped || !request || finished) return;
		// Zolang de QR open is snel (de speler is bezig); daarna rustig (goedkeuring duurt).
		timer = setTimeout(refresh, request.status === 'open' ? 3000 : 15000);
	}

	async function show(next: NameRequest) {
		request = next;
		qrDataUrl = next.walletUri ? await QRCode.toDataURL(next.walletUri, { width: 300, margin: 1 }) : '';
		schedule();
	}

	async function refresh() {
		if (!request) return;
		try {
			const response = await fetch(`/api/v1/provisioning/requests/${encodeURIComponent(request.requestId)}`);
			if (response.status === 404) {
				remember(null);
				request = null;
				return;
			}
			if (response.ok) await show(await response.json());
			else schedule();
		} catch {
			schedule();
		}
	}

	async function start() {
		busy = true;
		error = '';
		try {
			const response = await fetch('/api/v1/provisioning/requests', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ recovery })
			});
			const body = await response.json();
			if (!response.ok) throw new Error(body.error?.message ?? response.statusText);
			remember(body.requestId);
			await show(body);
		} catch (caught) {
			error = caught instanceof Error ? caught.message : String(caught);
		} finally {
			busy = false;
		}
	}

	function startOver() {
		remember(null);
		request = null;
		qrDataUrl = '';
		error = '';
	}

	onMount(async () => {
		let stored: string | null = null;
		try {
			stored = localStorage.getItem(STORAGE_KEY);
		} catch {
			stored = null;
		}
		if (stored) {
			request = { requestId: stored } as NameRequest;
			await refresh();
		}
	});

	onDestroy(() => {
		stopped = true;
		if (timer) clearTimeout(timer);
	});
</script>

<svelte:head>
	<title>Verus Arcade · Get a free name</title>
</svelte:head>

<main class="page">
	<p class="eyebrow">New player · VRSCTEST</p>
	<h1>Get a free VerusID name</h1>
	<p class="intro">
		No VerusID yet? Choose a name in Verus Mobile and Arcade registers it for you on the Verus testnet, for free.
		You get <strong>yourname.VRSCTEST@</strong>: a real identity that only your phone controls. During testing every
		name is approved by hand, so it can take a while.
	</p>

	{#if error}
		<p class="error">{error}</p>
	{/if}

	{#if !request}
		<fieldset class="choice">
			<legend>If you ever lose your phone, who may help you get your identity back?</legend>
			<label class:selected={recovery === 'self'}>
				<input type="radio" name="recovery" value="self" bind:group={recovery} />
				<span>
					<strong>Only me</strong> (recommended)
					<small>Nobody else can freeze or change your identity. If you lose your phone and your recovery phrase, the name is gone.</small>
				</span>
			</label>
			<label class:selected={recovery === 'arcade'}>
				<input type="radio" name="recovery" value="arcade" bind:group={recovery} />
				<span>
					<strong>Arcade@ may help me</strong>
					<small>If you lose access, Arcade@ can freeze your identity and move it to a new phone. That also means Arcade@ could freeze or take over this identity. Choose this only if you trust us.</small>
				</span>
			</label>
		</fieldset>
		<button class="primary" onclick={start} disabled={busy}>{busy ? 'Creating QR code…' : 'Show QR code'}</button>
		<p class="muted">You can change this later yourself, with an update of your identity.</p>
	{:else if request.status === 'open'}
		<section class="card">
			{#if qrDataUrl}
				<img class="qr" src={qrDataUrl} alt="QR code to request a VerusID name" />
				<a class="deeplink" href={request.walletUri}>Open in Verus Mobile</a>
			{/if}
			<ol>
				<li>Open Verus Mobile (testnet profile) and scan this code.</li>
				<li>Choose <strong>Request VerusID</strong> and type the name you want: lowercase letters, digits and dashes, 3 to 24 characters.</li>
				<li>Confirm. This page shows what happens next.</li>
			</ol>
			<p class="muted">
				Recovery: {request.recovery === 'arcade' ? 'Arcade@ may help you' : 'only you'}. The code is valid until
				{new Date(request.expiresAtMs).toLocaleTimeString()}.
			</p>
			<button class="text-button" onclick={startOver}>Start over</button>
		</section>
	{:else if request.status === 'requested'}
		<section class="card">
			<p class="state">Request received</p>
			<h2>{request.fullyQualifiedName}</h2>
			<p>Arcade still has to approve your name. You can close this page and come back later; Verus Mobile also tells you when your identity is ready.</p>
			<p class="muted">Recovery: {request.recovery === 'arcade' ? 'Arcade@ may help you' : 'only you'}.</p>
		</section>
	{:else if ['approved', 'committed', 'registered'].includes(request.status)}
		<section class="card">
			<p class="state">Approved · being registered</p>
			<h2>{request.fullyQualifiedName}</h2>
			<p>Arcade is registering your name on the Verus testnet. This takes a few blocks (a few minutes).</p>
			{#if request.commitmentTxid}<p class="tx">Name commitment <code>{request.commitmentTxid}</code></p>{/if}
			{#if request.registrationTxid}<p class="tx">Registration <code>{request.registrationTxid}</code></p>{/if}
		</section>
	{:else if request.status === 'complete'}
		<section class="card done">
			<p class="state">Done</p>
			<h2>{request.fullyQualifiedName} is yours</h2>
			<ol>
				<li>In Verus Mobile, open the notification <strong>Link VerusID … is ready</strong> and link your identity.</li>
				<li>Log in here with your new name.</li>
			</ol>
			<p class="muted">
				Recovery: {request.recovery === 'arcade' ? 'Arcade@ may help you' : 'only you'}. Identity
				<code>{request.identityAddress}</code>
			</p>
			<a class="primary link" href="/">Log in</a>
		</section>
	{:else if request.status === 'failed'}
		<section class="card">
			<p class="state error">Not registered</p>
			{#if request.fullyQualifiedName}<h2>{request.fullyQualifiedName}</h2>{/if}
			<p>{request.error ?? 'Your name could not be registered.'}</p>
			<button class="primary" onclick={startOver}>Try again</button>
		</section>
	{:else if request.status === 'expired'}
		<section class="card">
			<p class="state">This code has expired</p>
			<p>The QR code is valid for 30 minutes. Make a new one to try again.</p>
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
	.primary:disabled { opacity: 0.6; cursor: wait; }
	.card { display: grid; gap: 0.6rem; padding: 1rem; border: 1px solid #c7d1c7; border-radius: 0.9rem; background: #f4f7f2; }
	.card.done { border-color: #193d26; }
	.card p, .card ol { margin: 0; line-height: 1.5; }
	.card ol { padding-left: 1.2rem; display: grid; gap: 0.35rem; }
	.state { font-size: 0.7rem; font-weight: 800; text-transform: uppercase; letter-spacing: 0.08em; color: #3f6549; }
	.qr { display: block; width: min(100%, 18rem); margin: 0 auto; border-radius: 0.8rem; }
	.deeplink { justify-self: center; color: #2e6740; font-weight: 700; }
	.tx code, .muted code { overflow-wrap: anywhere; font-size: 0.72rem; }
	.muted { margin: 0; color: #6b776f; font-size: 0.8rem; }
	.text-button { justify-self: start; border: 0; background: transparent; color: #3f704c; padding: 0.3rem 0; cursor: pointer; text-decoration: underline; }
	.error { color: #8b2b2b; }
	.back { font-size: 0.85rem; color: #356c44; }
</style>
