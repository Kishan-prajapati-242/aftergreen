<script lang="ts">
  // What an investigation cannot do here yet, and what each step would
  // need, in plain words; the contracts in contracts/ define them exactly.
  // The log page builds an evidence bundle v2 of a received log
  // (contracts/ts/bundle-v2.ts). The first four steps below are implemented by
  // Aftergreen's command-line collector (collector/inspect, pair, source and
  // retrieve: inspection v0, success v0 with pair comparison v0, source
  // context v0, retrieval v1), offline; none runs in this site, and each
  // reads bundle v1 only, which cannot record a read made with a signed-in
  // user's authorization. Answering questions is built nowhere. event is the
  // run's trigger as read, when it has been.
  let { event }: { event: string | null } = $props();
</script>

<section class="card not-yet" aria-labelledby="not-yet-h">
  <h2 id="not-yet-h">Not available here yet</h2>
  <p class="fine">
    The log page can make an evidence bundle of a push run's failed job log: a checked record of the read, with the log's lines numbered, cleaned, redacted
    and selected around the failure and from the log's start and end. Aftergreen's command-line tools do more, offline, but only from bundles of the earlier
    version, which cannot record a read made with your GitHub authorization, as these are. So none of these runs here, or on a bundle made here, yet:
  </p>
  <dl>
    <dt>A checked inspection of the log</dt>
    <dd>
      The same text patterns as the list of lines that look like errors, as a result that cites the bundle's lines, names the step start before each match, and
      says what was left out. Needs the inspection to read this bundle's version.
    </dd>
    <dt>Comparing with a passing run</dt>
    <dd>
      Also needs a passing run to compare with, captured as a baseline: the same-named job in an earlier push run of the same workflow, repository and branch,
      which succeeded. Finding and capturing one is not built here.
    </dd>
    <dt>What changed in workflow and dependency files</dt>
    <dd>Needs the bundle, that baseline, and those files as they were in both runs' commits, which this site does not read.</dd>
    <dt>Passages for a question</dt>
    <dd>Needs the bundle, the baseline and those files.</dd>
    <dt>Answers to questions</dt>
    <dd>Not built, here or anywhere in Aftergreen.</dd>
  </dl>
  {#if event !== null && event !== "push"}
    <p class="calm">This run was triggered by {event}, not by a push. Evidence bundles take only push runs, so no bundle can be made of it, and none of these could use it.</p>
  {/if}
</section>

<style>
  /* .card: AccountPages' rules for every dl and dt have these rules'
     specificity, and come later. */
  .card.not-yet dl {
    margin: 12px 0;
  }
  /* The names of the steps stand out from what each needs. */
  .card.not-yet dt {
    color: var(--ink);
    font-weight: 560;
  }
  .not-yet dd {
    color: var(--ink-2);
    max-width: 68ch;
  }
</style>
