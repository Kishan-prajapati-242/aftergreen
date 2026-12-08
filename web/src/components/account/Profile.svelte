<script lang="ts">
  // #account: sign-in when signed out; the profile, its display name and
  // signing out when signed in.
  import { tick } from "svelte";
  import { LIMITS, checkText, type Me, type SignInError } from "../../../../contracts/ts/account-api-v0.ts";
  import { FAILURES, SIGN_IN_MESSAGES } from "../../lib/account.ts";
  import { account, change, loadMe } from "../../lib/account.svelte.ts";
  import { announce } from "../../lib/announce.svelte.ts";
  import { moment } from "../../lib/format.ts";

  let { error }: { error: SignInError | null; onnavigate: (hash: string) => void } = $props();
  const me = $derived(account.me);

  let name = $state("");
  let saving = $state(false);
  let message = $state("");
  // The field starts from the saved name, and returns to it after a save.
  $effect(() => {
    if (me?.signedIn) name = me.user.displayName;
  });

  async function save(e: SubmitEvent) {
    e.preventDefault();
    if (saving) return;
    const checked = checkText(name, LIMITS.displayNameMax);
    if (!checked.ok) {
      message = FAILURES["invalid-display-name"];
      return;
    }
    saving = true;
    const r = await change<Me>("PATCH", "/api/profile", { displayName: checked.value });
    saving = false;
    if (r.ok) {
      account.me = r.data;
      message = "Saved.";
    } else message = FAILURES[r.code];
  }

  // Signing out replaces this page, and the button with it, so focus moves
  // to the new page's heading, as it does on a change of page.
  let leaving = $state(false);
  async function signOut() {
    if (leaving) return;
    leaving = true;
    const r = await change<void>("POST", "/api/auth/logout");
    await loadMe(true);
    leaving = false;
    announce(r.ok ? "Signed out." : FAILURES[r.code]);
    await tick();
    const heading = document.querySelector<HTMLElement>("main h1");
    if (heading && !account.me?.signedIn) {
      heading.setAttribute("tabindex", "-1");
      heading.focus({ preventScroll: true });
      heading.addEventListener("blur", () => heading.removeAttribute("tabindex"), { once: true });
    }
  }

  const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
</script>

{#if me && !me.signedIn}
  <div class="wrap page">
    <h1>Sign in</h1>
    {#if error}<p class="problem" role="alert">{SIGN_IN_MESSAGES[error]}</p>{/if}
    <section class="card" aria-labelledby="why">
      <h2 id="why">An account keeps your investigations</h2>
      <p class="fine">
        Signing in with GitHub gives this site a token, which it uses once to read your GitHub profile; then the server asks GitHub to revoke it, and it is never
        stored. The site keeps your GitHub user ID and login, and takes your name as your first display name. Reading a run or a job's log later goes through
        GitHub again, each time you ask.
      </p>
      {#if me.signIn === "available"}
        <div class="actions">
          <a class="btn btn-primary" href="/api/auth/login">Sign in with GitHub</a>
        </div>
      {:else if error !== "not-configured"}
        <p class="problem">{SIGN_IN_MESSAGES["not-configured"]}</p>
      {/if}
    </section>
  </div>
{:else if me?.signedIn}
  <div class="wrap page">
    <h1>Your profile</h1>

    <section class="card" aria-labelledby="who">
      <h2 id="who">GitHub account</h2>
      <dl>
        <dt>Login</dt>
        <dd><a href={`https://github.com/${me.user.login}`} rel="noreferrer">{me.user.login}</a></dd>
        <dt>User ID</dt>
        <dd>{me.user.githubId}</dd>
        <dt>First signed in</dt>
        <dd>{day(me.user.createdAt)}</dd>
        <dt>This session ends</dt>
        <dd>{moment(me.sessionExpiresAt)}</dd>
      </dl>
      <div class="actions">
        <!-- aria-disabled, not disabled: focus stays on the button while it
             signs out. -->
        <button class="btn btn-quiet" onclick={signOut} aria-disabled={leaving ? "true" : undefined}>Sign out</button>
      </div>
    </section>

    <form class="card" onsubmit={save} autocomplete="off" aria-labelledby="name-h">
      <h2 id="name-h">Display name</h2>
      <div class="field">
        <label for="display-name">Display name</label>
        <input
          id="display-name"
          type="text"
          bind:value={name}
          spellcheck="false"
          autocomplete="off"
          autocapitalize="off"
          aria-describedby="display-name-hint"
          oninput={() => (message = "")}
        />
        <p class="hint" id="display-name-hint">Kept by this site. For now it is shown only here.</p>
      </div>
      <div class="actions">
        <button class="btn btn-primary" type="submit" aria-disabled={saving ? "true" : undefined}>Save the name</button>
      </div>
      <p class="status" role="status">{message}</p>
    </form>

    <section class="card" aria-labelledby="kept">
      <h2 id="kept">What this site keeps about you</h2>
      <ul class="kept">
        <li>Your GitHub user ID and login, when you first and last signed in, and the display name above with when it last changed.</li>
        <li>For each session: when it began and ends, its CSRF token, and a hash of its token, never the token.</li>
        <li>For each investigation: its title, its run's owner, repository, run, attempt and job numbers, when it was saved, and the failed job you chose.</li>
        <li>
          For each run read from GitHub: when it was read, and the attempt's details, each checked and made safe to show: its workflow, title, trigger, branch,
          commit, outcome, times, and each job's name, outcome, times and failed steps.
        </li>
        <li>For each job log received: when, its size, its SHA-256, whether it arrived complete, and the size GitHub's storage declared. Not its text.</li>
      </ul>
      <p class="fine">
        No GitHub token is stored: each one is used for one sign-in or one read, and then the server asks GitHub to revoke it. The refresh token GitHub gives
        with each is never read or kept; GitHub does not say whether revoking the token ends it, and revoking the app in your GitHub settings revokes all of
        its tokens. Each investigation can be deleted with everything read for it; deleting the account itself is not built yet.
      </p>
    </section>

    <section class="card" aria-labelledby="saved-count">
      <h2 id="saved-count">Investigations</h2>
      <p class="fine">{me.investigations.count} of {me.investigations.limit} saved.</p>
      <div class="actions">
        <a class="btn btn-quiet" href="#investigations">Your investigations</a>
      </div>
    </section>
  </div>
{/if}

<style>
  .page {
    display: grid;
    gap: 18px;
    justify-items: start;
  }
  .page > :global(*) {
    max-width: min(900px, 100%);
  }
  .hint {
    font-size: 13.5px;
    color: var(--ink-2);
  }
  .page h1 {
    margin-bottom: 0;
  }
  .card :global(dl),
  .field {
    margin-top: 10px;
  }
  .kept {
    margin: 10px 0 12px;
    padding-left: 1.2em;
    display: grid;
    gap: 6px;
    font-size: 15px;
    line-height: 1.55;
    max-width: 72ch;
  }
</style>
