// The host's recoverable contract publication, called only by platform.postResult.
// Checkpoints are saved before mutations. Reports never enter this state.
import type {
  Comment,
  ConnectionWithLinkAdditions,
  Issue,
  LabelChange,
} from "@lutzseverino/postern";
import type { PlatformConventions } from "./factory-configuration.ts";
import {
  postResultComment,
  postResultLabels,
  type ResultPost,
} from "./run-result.ts";
import { isRunComment } from "./run-comment.ts";
import {
  attestationFormat,
  bodyRevision,
  contractFile,
  contractEvidence,
  commentDeletionIdentity,
  ContractPublicationStop,
  digest,
  ContractPublicationHold,
  hold,
  ledgerBranch,
  originalCommentBodies,
  readAttestation,
  readContractMode,
  request,
  same,
  sameLogin,
  sourceEdits,
  verifyBodyWrite,
  type Attestation,
  type Edit,
  type Intake,
  type SourceRecord,
  type WriterProof,
} from "./contract-protocol.ts";
import {
  acceptanceNotice,
  assessPreparedCandidate,
  currentBodyDecision,
  currentGrantNotice,
  preparedBriefFrame,
  preparedContractNotice,
  preparedReplacementNotice,
  requirePreparedProtocol,
} from "./contract-result.ts";
import type { GrantVerdict } from "./contract-result-v5.ts";
import {
  reviewAttestation,
  type ReviewAttestationFacts,
} from "./review-attestation.ts";
import { silentWaitMilliseconds } from "./wait.ts";

export type Publication = {
  mode: "prepared" | "body";
  cutoff?: string;
  original?: { body: string; edit: Edit; issue: string; createdAt: string };
  body?: string;
  published?: { revision: string; source: Attestation["source"] };
  evidence?: {
    id: number;
    nodeId: string;
    body: string;
    edit: Edit;
    url: string;
  };
  evidenceIntent?: { body: string; after: number; deletion: string | null };
  // Highest comment ID when candidate validation first held before a write.
  rejectedCandidateAfter?: number;
  notice?: string;
  noticeWait?: { startedAt: number; retriedAt?: number };
  condensedAcceptance?: true;
  // The revision and body source an acceptance attests, saved before its
  // attestation is posted as the evidence.
  accepted?: Pick<ReviewAttestationFacts, "revision" | "source">;
  readyRequested?: true;
  grantRequest?: {
    revision: string;
    source: NonNullable<GrantVerdict["contract"]["source"]>;
    afterReadyEvent: number | null;
    refusal?: { event: number; notice: string };
  };
};
type GrantNotice = NonNullable<Awaited<ReturnType<typeof currentGrantNotice>>>;
type RequestGrant = (
  notice: GrantNotice,
  noticedAt: number,
  prepare?: () => Promise<void>,
) => Promise<string | null>;
export type PublicationProgress = {
  state?: Publication;
  // Only independently authenticated issue-filing provenance may supply this.
  writerProof?: WriterProof;
  // Requests the validator's evaluation of the issue where the host is the
  // repository's runner, instead of dispatching its workflow.
  evaluate?(issue: number): void;
  now?(): Date;
  consolidate?: boolean;
  save(state: Publication): void;
};

export async function publishContract(
  connection: ConnectionWithLinkAdditions,
  configuration: PlatformConventions,
  number: number,
  post: ResultPost,
  progress: PublicationProgress,
): Promise<string | null | undefined> {
  if (!post.triage) return undefined;
  const mode = await readContractMode(connection);
  const saved = progress.state;
  if (
    saved &&
    (saved.mode !== mode.mode ||
      (mode.mode === "body" && saved.cutoff !== mode.cutoff))
  )
    return hold(
      "Publication mode changed while this triage result was in flight; keep publication frozen and re-triage in the current mode",
    );
  const state: Publication = saved ?? {
    mode: mode.mode,
    ...(mode.mode === "body" && { cutoff: mode.cutoff }),
    ...(progress.consolidate &&
      post.triage.revision !== undefined && {
        condensedAcceptance: true,
      }),
  };
  const save = () => {
    progress.save(state);
    progress.state = state;
  };
  if (!saved) save();
  const waitForNotice = async (
    reason?: ContractPublicationHold,
  ): Promise<null> => {
    const now = (progress.now?.() ?? new Date()).getTime();
    const wait = state.noticeWait;
    if (
      !wait ||
      (wait.retriedAt === undefined &&
        now - wait.startedAt >= silentWaitMilliseconds)
    ) {
      // Checkpoint the attempt before sending. A lost response or restart
      // must not resend it, and the bound still permits one further attempt.
      state.noticeWait = wait
        ? { ...wait, retriedAt: now }
        : { startedAt: now };
      save();
      await evaluate(connection, number, progress);
    }
    if (reason) throw reason;
    return null;
  };
  const tracker = connection.issueTracker;
  const ready = configuration.labels.ready;
  const finish = async () => {
    for (const label of post.remove)
      if ((await tracker.issue(number)).labels.includes(label))
        await tracker.removeLabel(number, label);
    return state.evidence!.url;
  };
  const readyChanges = async () =>
    (await tracker.labelChanges(number)).filter(({ label }) => label === ready);

  async function settleGrant(
    request: NonNullable<Publication["grantRequest"]>,
  ) {
    // A restart resumes the readiness phase against the exact published
    // evidence, even when a refusal has changed the validator's proof notice.
    const read = async () => {
      const savedEvidence = state.evidence!;
      const comments = await tracker.comments(number);
      const evidence = comments.find(({ id }) => id === savedEvidence.id);
      const evidenceCurrent =
        evidence?.nodeId === savedEvidence.nodeId &&
        evidence.body === savedEvidence.body &&
        (!post.triage!.author ||
          sameLogin(evidence.author?.login, post.triage!.author)) &&
        same(
          (await sourceEdits(connection, [evidence.nodeId]))[evidence.nodeId!],
          savedEvidence.edit,
        );
      const notice = await currentGrantNotice(
        connection,
        configuration,
        number,
        comments,
      );
      return { evidenceCurrent, notice, changes: await readyChanges() };
    };
    const matches = ({
      evidenceCurrent,
      notice,
    }: Awaited<ReturnType<typeof read>>) =>
      evidenceCurrent &&
      notice?.current &&
      notice.verdict.contract.status === "valid" &&
      notice.verdict.contract.revision === request.revision &&
      same(notice.verdict.contract.source, request.source) &&
      (mode.mode !== "body" ||
        (notice.verdict.selection?.cutoff?.id === mode.cutoff &&
          notice.verdict.selection.state !== "held"));
    let observed = await read();
    if (
      !observed.notice?.application &&
      !request.refusal &&
      !state.readyRequested &&
      matches(observed) &&
      (observed.changes.at(-1)?.id ?? null) === request.afterReadyEvent &&
      !(await tracker.issue(number)).labels.includes(ready) &&
      same(await readContractMode(connection), mode)
    ) {
      await tracker.addLabels(number, [ready]);
      state.readyRequested = true;
      save();
      observed = await read();
    }
    const { notice, changes } = observed;
    const after = changes.findIndex(({ id }) => id === request.afterReadyEvent);
    const application =
      request.afterReadyEvent === null || after >= 0
        ? changes[after + 1]
        : undefined;
    if (
      application &&
      notice?.application &&
      matches(observed) &&
      String(changes.at(-1)?.id) === notice.application.id
    ) {
      if (!state.readyRequested) {
        state.readyRequested = true;
        save();
      }
      return finish();
    }
    const grant = notice?.verdict.grant;
    if (
      !request.refusal &&
      notice?.current &&
      grant?.status === "refused" &&
      application?.action === "added" &&
      sameLogin(application.actor?.login, post.triage!.author) &&
      grant.application?.label === ready &&
      grant.application.id === String(application.id) &&
      sameLogin(grant.application.actor, application.actor?.login) &&
      Date.parse(grant.application.at) === Date.parse(application.time)
    ) {
      request.refusal = { event: application.id, notice: notice.comment.url };
      state.notice = notice.comment.url;
      save();
    }
    if (request.refusal) {
      // The label API removes by name. Read the timeline immediately before
      // deleting so a later application visible to the tracker is preserved.
      if (
        (await tracker.issue(number)).labels.includes(ready) &&
        (await readyChanges()).at(-1)?.id === request.refusal.event
      )
        await tracker.removeLabel(number, ready);
      throw new ContractPublicationHold(
        `[The configured validator's notice](${request.refusal.notice}) refused the factory's readiness application. A maintainer can repair it by ensuring \`${ready}\` is removed, then re-applying it at the exact reviewed revision \`${request.revision}\`.`,
      );
    }
    if (!observed.evidenceCurrent)
      return hold(
        "Publication evidence changed while waiting for the readiness verdict",
      );
    return waitForNotice();
  }

  const requestGrant: RequestGrant = async (notice, noticedAt, prepare) => {
    const { contract } = notice.verdict;
    if (
      !notice.current ||
      contract.status !== "valid" ||
      !contract.revision ||
      !contract.source
    )
      return waitForNotice();
    if (notice.application) return finish();
    const issue = await tracker.issue(number);
    const changes = await readyChanges();
    let afterReadyEvent = changes.at(-1)?.id ?? null;
    if (issue.labels.includes(ready)) {
      // Recover requests from checkpoints saved before the event frontier was
      // recorded. An existing grant from another actor is handled by Canon.
      const applied = changes.at(-1);
      if (
        applied?.action !== "added" ||
        !sameLogin(applied.actor?.login, post.triage!.author) ||
        !(Date.parse(applied.time) > noticedAt)
      )
        return waitForNotice();
      afterReadyEvent = changes.at(-2)?.id ?? null;
    } else {
      if (state.readyRequested || !post.add.includes(ready))
        return waitForNotice();
      if (!afterNoticeSecond(progress, noticedAt)) return null;
      await prepare?.();
    }
    state.grantRequest = {
      revision: contract.revision,
      source: contract.source,
      afterReadyEvent,
    };
    save();
    return settleGrant(state.grantRequest);
  };

  if (state.grantRequest) return settleGrant(state.grantRequest);
  if (post.triage.revision !== undefined)
    return acceptContract(connection, configuration, number, post, {
      state,
      save,
      progress,
      waitForNotice,
      requestGrant,
    });
  if (mode.mode === "prepared") {
    const author = post.triage.author;
    const commentsBeforePublication = await tracker.comments(number);
    requirePreparedProtocol(commentsBeforePublication, configuration);
    const restoreTriage = async () => {
      const triage = configuration.labels.triage;
      if (triage && !(await tracker.issue(number)).labels.includes(triage))
        await tracker.addLabels(number, [triage]);
    };
    const rejectedAfter = state.evidence
      ? undefined
      : state.rejectedCandidateAfter;
    if (rejectedAfter !== undefined || state.evidence || state.evidenceIntent) {
      const replacement = await preparedReplacementNotice(
        connection,
        configuration,
        number,
        commentsBeforePublication,
        rejectedAfter !== undefined
          ? { after: rejectedAfter }
          : {
              editedEvidence: (selected) =>
                preparedEvidenceEdit(
                  connection,
                  number,
                  state,
                  commentsBeforePublication,
                  selected,
                  author,
                  configuration.contractResult.author,
                ),
            },
      );
      if (replacement) {
        if (!same(await readContractMode(connection), mode))
          return hold("Cutoff changed before settling the prepared result");
        await restoreTriage();
        const held =
          rejectedAfter === undefined
            ? "edited evidence"
            : "the unpublished candidate";
        throw new ContractPublicationStop(
          `[The configured validator's notice](${replacement.comment.url}) selects a fresh brief after ${held} was held; publication requests no readiness`,
        );
      }
    }
    const ordinary = post.add.filter((label) => label !== ready);
    const body =
      state.evidenceIntent?.body ??
      state.evidence?.body ??
      (commentsBeforePublication.some(({ body }) => body === post.comment)
        ? post.comment
        : preparedBriefFrame(post.comment));
    const applyLabels = () =>
      postResultLabels(tracker, number, { ...post, add: ordinary });
    const created = await evidenceComment(
      connection,
      number,
      state,
      save,
      body,
      post.marker,
      author,
      configuration.contractResult,
      async (comments) => {
        try {
          await assessPreparedCandidate(
            connection,
            configuration,
            number,
            body,
            comments,
          );
        } catch (error) {
          if (
            error instanceof ContractPublicationHold &&
            state.rejectedCandidateAfter === undefined
          ) {
            state.rejectedCandidateAfter = comments.reduce(
              (last, { id }) => Math.max(last, id),
              0,
            );
            save();
          }
          throw error;
        }
        // Clear the unpublished checkpoint before a write can be attempted.
        if (state.rejectedCandidateAfter !== undefined) {
          delete state.rejectedCandidateAfter;
          save();
        }
        await applyLabels();
      },
    );
    if (!created) await applyLabels();
    if (!same(await readContractMode(connection), mode))
      return hold(
        "Cutoff changed before legacy readiness; hold and re-triage in body mode",
      );
    const comments = await tracker.comments(number);
    const evidence = comments.find((c) => c.id === state!.evidence!.id);
    if (
      !evidence ||
      evidence.body !== state.evidence!.body ||
      (post.triage.author &&
        !sameLogin(evidence.author?.login, post.triage.author)) ||
      !same(
        (await sourceEdits(connection, [evidence.nodeId]))[evidence.nodeId!],
        state.evidence!.edit,
      )
    )
      return hold("Legacy evidence was deleted or edited before readiness");
    const v5 = await currentGrantNotice(
      connection,
      configuration,
      number,
      comments,
    );
    let notice;
    try {
      notice = preparedContractNotice(
        comments,
        configuration,
        evidence,
        v5?.current ? v5.verdict : undefined,
      );
    } catch (error) {
      if (error instanceof ContractPublicationHold) return waitForNotice(error);
      // The stop names the triage state, which the issue keeps or regains.
      if (error instanceof ContractPublicationStop) await restoreTriage();
      throw error;
    }
    if (!notice) return waitForNotice();
    if (state.notice !== notice.comment.url) {
      state.notice = notice.comment.url;
      save();
    }
    const noticedAt = Math.max(
      Date.parse(notice.publishedAt),
      Date.parse(evidence.createdAt),
    );
    if (v5) return requestGrant(v5, noticedAt);
    if (!state.readyRequested) {
      const issue = await tracker.issue(number);
      if (issue.labels.includes(ready))
        recoverReadiness(
          (await tracker.labelChanges(number)).findLast(
            (c) => c.label === ready,
          ),
          post.triage.author,
          noticedAt,
          "prepared",
        );
      else {
        if (!afterNoticeSecond(progress, Date.parse(notice.publishedAt)))
          return null;
        if (post.add.includes(ready)) await tracker.addLabels(number, [ready]);
      }
      state.readyRequested = true;
      save();
    }
    return finish();
  }
  const triage = configuration.triageResult;
  if (!triage || !configuration.runKinds?.triage)
    return hold(
      "Body publication requires configured triage author and run kind",
    );
  const base = `/repos/${connection.repository.path}`;
  const file = await contractFile<SourceRecord>(
    connection,
    `issues/${number}.json`,
    ledgerBranch,
  );
  let record = file?.value;
  let recordSha = file?.sha;
  let issue = await tracker.issue(number);
  const editOf = async (current: Issue) =>
    (await sourceEdits(connection, [current.nodeId]))[current.nodeId!];
  let edit = await editOf(issue);
  if (!issue.nodeId || !issue.author)
    return hold("Issue intake identity or original author is unavailable");
  if (
    record &&
    (record.issue !== issue.nodeId || record.cutoff !== mode.cutoff)
  )
    return hold("Durable source record conflicts with this issue/cutoff");
  if (!record && mode.receipt.issues.some((entry) => entry.number === number))
    return hold(
      "Inventoried original/source history is missing; recover the authenticated ledger history",
    );
  const persist = async (next: SourceRecord) => {
    const response = (await request(connection, {
      method: "PUT",
      path: `${base}/contents/issues/${number}.json`,
      body: {
        message: `chore: record issue contract facts for issues/${number}.json`,
        branch: ledgerBranch,
        content: Buffer.from(`${JSON.stringify(next, null, 2)}\n`).toString(
          "base64",
        ),
        ...(recordSha && { sha: recordSha }),
      },
    })) as { content?: { sha?: string } };
    if (!response?.content?.sha)
      return hold(
        "Contract ledger write did not return its compare-and-swap identity",
      );
    record = next;
    recordSha = response.content.sha;
  };
  if (!record?.intake) {
    // A possible previous Brief is not authenticated original intake. This is
    // conservative containment, not a competing Markdown contract selector.
    if (hasSection(issue.body, "agent brief"))
      return hold(
        "Original request is unavailable or ambiguous; recover authenticated intake",
      );
    const intake: Intake = {
      original: issue.body,
      author: issue.author.login,
      writerRun: null,
      writerProof: null,
      sourceEdit: edit,
    };
    await persist({
      ...record,
      issue: issue.nodeId,
      cutoff: mode.cutoff,
      migrated: record?.migrated ?? false,
      retired: record?.retired ?? false,
      intake,
    });
  }
  let intake = record!.intake!;
  if (progress.writerProof) {
    const proof = progress.writerProof;
    if (
      !sameLogin(intake.author, triage.author) ||
      proof.repository !== connection.repository.path ||
      proof.issue !== issue.nodeId ||
      !same(proof.sourceEdit, intake.sourceEdit) ||
      !proof.run.trim() ||
      (intake.writerRun && intake.writerRun !== proof.run)
    )
      return hold(
        "Authenticated intake writer proof conflicts with preserved intake",
      );
    if (!intake.writerRun) {
      intake = { ...intake, writerRun: proof.run, writerProof: proof };
      await persist({ ...record!, intake });
    }
  }
  if (
    sameLogin(intake.author, triage.author) &&
    (!intake.writerRun ||
      intake.writerRun === post.triage.run ||
      !intake.writerProof ||
      intake.writerProof.run !== intake.writerRun ||
      intake.writerProof.issue !== issue.nodeId ||
      intake.writerProof.repository !== connection.repository.path ||
      !same(intake.writerProof.sourceEdit, intake.sourceEdit))
  )
    return hold(
      "Factory-authored intake has the same or unknown writer run; obtain independent person review or recover authenticated writer provenance",
    );
  if (typeof intake.original !== "string" || typeof intake.author !== "string")
    return hold("Preserved original intake is unreadable");
  if (
    !state.published &&
    !(await currentBodyDecision(connection, configuration, number, mode, true))
  ) {
    await evaluate(connection, number, progress);
    return null;
  }
  if (!state.original) {
    if (hasSection(post.triage.brief, "original request"))
      return hold(
        "The model result includes Original request; re-triage with intake supplied only by the host",
      );
    state.original = {
      body: issue.body,
      issue: issue.nodeId,
      edit,
      createdAt: issue.createdAt,
    };
    state.body = `${post.triage.brief.trimEnd()}\n\n## Original request\n\n${intake.original}`;
    if (state.body.length > 65_536)
      return hold(
        "Body brief with preserved original exceeds the platform body limit",
      );
    save();
  }
  if (!state.published) {
    const ordinary = post.add.filter(
      (label) =>
        label !== configuration.labels.ready && !issue.labels.includes(label),
    );
    await postResultLabels(tracker, number, { ...post, add: ordinary });
    if (issue.body === state.body && !same(edit, state.original.edit)) {
      await verifyBodyWrite(
        connection,
        issue,
        edit,
        state.original,
        state.body!,
        triage.author,
      );
      state.published = bodyRevision(issue, edit);
      save();
    } else if (
      issue.body !== state.original.body ||
      !same(edit, state.original.edit)
    )
      return hold(
        "Issue changed before body publication; preserve the concurrent edit",
      );
  }
  if (!state.published) {
    // Refetch mode and source immediately before replacing intake. GitHub has
    // no body compare-and-swap; the serialized publisher must retain the freeze.
    if (!same(await readContractMode(connection), mode))
      return hold("Contract mode changed before body write");
    issue = await tracker.issue(number);
    edit = await editOf(issue);
    if (issue.body !== state.original.body || !same(edit, state.original.edit))
      return hold("Issue changed at the body publication boundary");
    await request(connection, {
      method: "PATCH",
      path: `${base}/issues/${number}`,
      body: { body: state.body },
    });
    issue = await tracker.issue(number);
    edit = await editOf(issue);
    if (issue.body !== state.body)
      return hold("Published body was concurrently changed");
    await verifyBodyWrite(
      connection,
      issue,
      edit,
      state.original,
      state.body!,
      triage.author,
    );
    state.published = bodyRevision(issue, edit);
    save();
  }
  if (
    issue.body !== state.body ||
    !same(bodyRevision(issue, edit), state.published)
  )
    return hold(
      "Body revision changed during publication; the old acceptance cannot be replayed",
    );
  const decide = () =>
    currentBodyDecision(connection, configuration, number, mode);
  const unchanged = async () => {
    const current = await tracker.issue(number);
    if (
      current.body !== state!.body ||
      !same(bodyRevision(current, await editOf(current)), state!.published)
    )
      return hold("Body changed at a publication recovery boundary");
  };
  // The first validator notice must identify the actual published body before
  // evidence is minted. Waiting returns to the same host result-first path.
  const noticed = await decide();
  if (
    !noticed ||
    noticed.result.revision !== state.published.revision ||
    !same(noticed.result.source, state.published.source)
  )
    return null;
  if (!state.evidence) {
    await unchanged();
    const payload: Attestation = {
      format: attestationFormat,
      repository: connection.repository.path,
      issue: state.original.issue,
      run: post.triage.run,
      outcome: "success",
      ...state.published,
      intake: { author: intake.author, writerRun: intake.writerRun },
    };
    const evidenceBody = `Triage evidence for the exact body revision.\n\n${post.triage.footer}\n<!-- ${triage.marker} ${JSON.stringify({ run: post.triage.run })} -->\n<!-- repo-canon:triage-attestation ${JSON.stringify(payload)} -->`;
    await evidenceComment(
      connection,
      number,
      state,
      save,
      evidenceBody,
      `<!-- ${triage.marker} ${JSON.stringify({ run: post.triage.run })} -->`,
      triage.author,
      configuration.contractResult,
    );
  }
  const evidence = (await tracker.comments(number)).find(
    (c) => c.id === state.evidence!.id,
  );
  if (
    !evidence ||
    evidence.body !== state.evidence!.body ||
    !sameLogin(evidence.author?.login, triage.author) ||
    !same(
      (await sourceEdits(connection, [evidence.nodeId]))[evidence.nodeId!],
      state.evidence!.edit,
    )
  )
    return hold(
      "Exact body attestation is missing or edited; recover fresh applicable proof/acceptance",
    );
  const publication = {
    payload: readAttestation(evidence)!,
    attestation: {
      id: String(evidence.id),
      revision: digest(evidence.body),
      edit: state.evidence!.edit,
    },
  };
  await unchanged();
  if (
    record!.publication &&
    record!.publication.attestation.id === publication.attestation.id &&
    (!same(record!.publication.payload, publication.payload) ||
      !same(record!.publication.attestation, publication.attestation))
  )
    return hold(
      "Stored body publication evidence conflicts with its immutable identity",
    );
  if (
    !same(record!.publication?.payload, publication.payload) ||
    !same(record!.publication?.attestation, publication.attestation)
  )
    await persist({ ...record!, migrated: true, retired: true, publication });
  // Request evaluation on retries too: persistence may have succeeded after
  // the validator already evaluated the evidence comment, through its
  // workflow or runner delivery. No polling delay or synthetic approval.
  await evaluate(connection, number, progress);
  const proofNotice = await decide();
  const association = proofNotice?.result.factoryTriage;
  if (
    !proofNotice ||
    !["awaiting-review", "approved"].includes(proofNotice.result.status) ||
    !same(association, {
      run: post.triage.run,
      ...state.published,
      attestation: publication.attestation,
      intake: publication.payload.intake,
    })
  )
    return null;
  if (state.notice !== proofNotice.comment.url) {
    state.notice = proofNotice.comment.url;
    save();
  }
  const durable = await contractFile<SourceRecord>(
    connection,
    `issues/${number}.json`,
    ledgerBranch,
  );
  const proofNoticedAt = durable?.value.publication?.noticedAt;
  if (!proofNoticedAt || !Number.isFinite(Date.parse(proofNoticedAt)))
    return null;
  const changes = await tracker.labelChanges(number);
  const applied = changes.findLast((c) => c.label === ready);
  issue = await tracker.issue(number);
  const noticedAt = Math.max(
    Date.parse(proofNoticedAt),
    Date.parse(proofNotice.result.publishedAt!),
  );
  const prepare = async () => {
    await unchanged();
    await postResultLabels(tracker, number, {
      ...post,
      add: post.add.filter((label) => label !== ready),
    });
  };
  if (proofNotice.grantVerdict)
    return requestGrant(proofNotice.grantVerdict, noticedAt, prepare);
  if (!state.readyRequested) {
    if (issue.labels.includes(ready))
      recoverReadiness(applied, triage.author, noticedAt, "body/proof");
    else {
      if (!afterNoticeSecond(progress, noticedAt)) return null;
      await prepare();
      await tracker.addLabels(number, [ready]);
    }
    state.readyRequested = true;
    save();
  }
  const approved = await decide();
  if (
    !approved ||
    approved.result.status !== "approved" ||
    approved.result.label !== ready ||
    (!approved.grantVerdict &&
      approved.result.reviewEventId !==
        String(
          applied?.id ??
            (await tracker.labelChanges(number)).findLast(
              (c) => c.label === ready,
            )?.id,
        )) ||
    approved.result.factoryTriage?.run !== post.triage.run
  )
    return null;
  return finish();
}

// Accepts the existing revision a triage result reviewed: posts Repo Canon's
// review attestation of it in the result's frame, waits for the validator's
// notice evaluated after it, and applies readiness once that notice names
// the attested revision. A body changed before the attestation, or a notice
// naming another revision, stops without readiness in the triage state.
async function acceptContract(
  connection: ConnectionWithLinkAdditions,
  configuration: PlatformConventions,
  number: number,
  post: ResultPost,
  {
    state,
    save,
    progress,
    waitForNotice,
    requestGrant,
  }: {
    state: Publication;
    save: () => void;
    progress: PublicationProgress;
    waitForNotice: (reason?: ContractPublicationHold) => Promise<null>;
    requestGrant: RequestGrant;
  },
): Promise<string | null> {
  const tracker = connection.issueTracker;
  const triage = configuration.triageResult;
  const requested = post.triage!.revision!;
  const attestation = reviewAttestation();
  if (!attestation)
    return hold(
      "The repository's installed issue-contract module has no review attestation",
    );
  if (!triage || !configuration.runKinds?.triage)
    return hold(
      "Acceptance requires the configured triage author and run kind",
    );
  const stop = async (reason: string): Promise<never> => {
    // The stop names the triage state, which the issue keeps or regains.
    const label = configuration.labels.triage;
    if (label && !(await tracker.issue(number)).labels.includes(label))
      await tracker.addLabels(number, [label]);
    throw new ContractPublicationStop(reason);
  };
  // The body source a notice names, as an attestation names it.
  const bodySource = (result: Record<string, unknown>) => {
    const source = result.source as { type?: unknown; editedAt?: unknown };
    return source?.type === "issue-body" &&
      (source.editedAt === null || typeof source.editedAt === "string")
      ? { type: "issue-body" as const, editedAt: source.editedAt }
      : null;
  };
  if (!state.evidence) {
    const issue = await tracker.issue(number);
    const comments = await tracker.comments(number);
    const v5 = await currentGrantNotice(
      connection,
      configuration,
      number,
      comments,
      issue,
    );
    if (v5 && !v5.current) return waitForNotice();
    if (v5 && issue.labels.includes(configuration.labels.ready)) {
      if (v5.verdict.contract.revision !== requested)
        return stop(
          `[The configured validator's notice](${v5.comment.url}) names another revision than the reviewed ${requested}; review the current revision`,
        );
      if (
        v5.verdict.contract.status === "invalid" &&
        v5.verdict.grant.status === "current"
      )
        throw new ContractPublicationHold(
          `Keep ${configuration.labels.ready} applied. Restore contract validity on the selected source and wait for a fresh valid verdict so the current grant can qualify again.`,
        );
      if (!v5.application)
        return hold(
          "The current revision has no matching readiness grant; obtain a new ready application and verdict",
        );
      const link = await postResultComment(tracker, number, post);
      await postResultLabels(tracker, number, {
        ...post,
        add: post.add.filter((label) => label !== configuration.labels.ready),
      });
      for (const label of post.remove)
        if ((await tracker.issue(number)).labels.includes(label))
          await tracker.removeLabel(number, label);
      return link;
    }
    const notice = acceptanceNotice(comments, configuration);
    if (!notice) return waitForNotice();
    const source = bodySource(notice.result);
    const editedAt = source?.editedAt ?? null;
    if (
      notice.result.revision !== requested ||
      !source ||
      (editedAt === null || issue.bodyEditTime === null
        ? editedAt !== issue.bodyEditTime
        : Date.parse(editedAt) !== Date.parse(issue.bodyEditTime)) ||
      (state.accepted && !same(source, state.accepted.source))
    )
      return stop(
        `the body changed after its review: [the configured validator's notice](${notice.comment.url}) or the issue's last edit names another revision than the reviewed ${requested}; publication posts no attestation and requests no readiness`,
      );
    if (!state.accepted) {
      state.accepted = { revision: requested, source };
      save();
    }
    if (!issue.nodeId)
      return hold("The issue's node ID is unavailable for its attestation");
    const line = attestation({
      repository: connection.repository.path,
      issue: issue.nodeId,
      run: post.triage!.run,
      ...state.accepted,
    });
    const report = state.condensedAcceptance
      ? `✅ **Contract holds**\n\n<details>\n<summary>Reviewed revision</summary>\n\n\`${requested}\`\n\n</details>\n\n${post.triage!.footer}\n`
      : post.comment.slice(0, -post.marker.length);
    await evidenceComment(
      connection,
      number,
      state,
      save,
      `${report}${line}\n${post.marker}`,
      post.marker,
      triage.author,
      configuration.contractResult,
    );
  }
  const comments = await tracker.comments(number);
  const evidence = comments.find((c) => c.id === state.evidence!.id);
  if (
    !evidence ||
    evidence.body !== state.evidence!.body ||
    !sameLogin(evidence.author?.login, triage.author) ||
    !same(
      (await sourceEdits(connection, [evidence.nodeId]))[evidence.nodeId!],
      state.evidence!.edit,
    )
  )
    return hold(
      "The review attestation was deleted or edited before readiness; post no second one",
    );
  const v5 = await currentGrantNotice(
    connection,
    configuration,
    number,
    comments,
  );
  if (v5 && !v5.current) return waitForNotice();
  // Only a notice evaluated in a later second than the attestation decides.
  const notice = acceptanceNotice(comments, configuration);
  const second = (time: unknown) =>
    typeof time === "string" ? Math.floor(Date.parse(time) / 1000) : NaN;
  if (
    !notice ||
    !(second(notice.result.evaluatedAt) > second(evidence.createdAt))
  )
    return waitForNotice();
  const link = `[the configured validator's notice](${notice.comment.url})`;
  if (
    notice.result.revision !== state.accepted!.revision ||
    !same(bodySource(notice.result), state.accepted!.source)
  )
    return stop(
      `${link}, evaluated after the review attestation, names another revision than the attested ${state.accepted!.revision}; publication requests no readiness`,
    );
  const status = String(notice.result.status);
  if (!["awaiting-review", "approved"].includes(status))
    return waitForNotice(
      new ContractPublicationHold(
        `${link} for the attested revision is ${status} and permits no readiness request; a later notice naming the attestation publishes the retained result`,
      ),
    );
  const review = notice.review;
  if (review?.attestation.id !== String(evidence.id))
    return waitForNotice(
      new ContractPublicationHold(
        `${link}, evaluated after the review attestation, names no review attestation of it`,
      ),
    );
  if (review.refusal !== null)
    return waitForNotice(
      new ContractPublicationHold(
        `${link} refuses the review attestation: ${review.refusal}`,
      ),
    );
  if (state.notice !== notice.comment.url) {
    state.notice = notice.comment.url;
    save();
  }
  const ready = configuration.labels.ready;
  // Later notices carry the original publication time of the attestation.
  const noticedAt = Date.parse(review.publishedAt ?? notice.comment.updatedAt);
  const prepare = () =>
    postResultLabels(tracker, number, {
      ...post,
      add: post.add.filter((label) => label !== ready),
    });
  if (v5) return requestGrant(v5, noticedAt, prepare);
  if (!state.readyRequested) {
    const alreadyReady = (await tracker.issue(number)).labels.includes(ready);
    if (alreadyReady)
      recoverReadiness(
        (await tracker.labelChanges(number)).findLast((c) => c.label === ready),
        triage.author,
        noticedAt,
        "review attestation",
      );
    else {
      if (!afterNoticeSecond(progress, noticedAt)) return null;
      await prepare();
      if (post.add.includes(ready)) await tracker.addLabels(number, [ready]);
    }
    state.readyRequested = true;
    save();
  }
  for (const label of post.remove)
    if ((await tracker.issue(number)).labels.includes(label))
      await tracker.removeLabel(number, label);
  return state.evidence!.url;
}

// Asks for the validator's evaluation of the issue: through the runner's
// serialized delivery where the host is the repository's runner, otherwise by
// dispatching the installed workflow.
async function evaluate(
  connection: ConnectionWithLinkAdditions,
  number: number,
  progress: PublicationProgress,
): Promise<void> {
  if (progress.evaluate) return progress.evaluate(number);
  await request(connection, {
    method: "POST",
    path: `/repos/${connection.repository.path}/dispatches`,
    body: {
      event_type: "repo-canon-issue-contract",
      client_payload: { issue: number },
    },
  });
}

// Canon rejects same-second notice/acceptance. A later host pass retries.
function afterNoticeSecond(
  progress: PublicationProgress,
  noticedAt: number,
): boolean {
  const now = (progress.now?.() ?? new Date()).getTime();
  return Math.floor(now / 1000) * 1000 > noticedAt;
}

// An interrupted readiness write can be recovered only from our actor's event
// after the matching notice. Never duplicate a carried event. Without a
// configured triage author, factory readiness grants nothing, so admission
// still needs a person's approved event.
function recoverReadiness(
  applied: LabelChange | undefined,
  author: string,
  noticedAt: number,
  route: string,
): void {
  if (
    !applied ||
    applied.action !== "added" ||
    (author && !sameLogin(applied.actor?.login, author)) ||
    Date.parse(applied.time) <= noticedAt
  )
    hold(
      `Readiness predates the matching ${route} notice or belongs to another reviewer`,
    );
}

// This is only a duplicate-preservation guard, not contract selection or
// structure validation. Prose may discuss these names freely. Ambiguous
// existing section syntax holds for authenticated intake recovery; Canon
// remains the sole interpreter of the completed brief.
function hasSection(markdown: string, name: string): boolean {
  const normalized = markdown.replace(/[*_`]/g, "").replace(/\r\n?/g, "\n");
  return normalized.split("\n").some((line, index, lines) => {
    const heading = line
      .replace(/^\s{0,3}#{1,6}\s+/, "")
      .replace(/\s+#+\s*$/, "")
      .trim()
      .toLowerCase();
    return (
      (heading === name &&
        (/^\s{0,3}#{1,6}\s+/.test(line) ||
          /^\s*(?:=+|-+)\s*$/.test(lines[index + 1] ?? ""))) ||
      new RegExp(
        `^\\s*<h[1-6](?:\\s[^>]*)?>\\s*${name}\\s*</h[1-6]>\\s*$`,
        "i",
      ).test(line)
    );
  });
}

// Identify the edited evidence without adopting it into the checkpoint.
async function preparedEvidenceEdit(
  connection: ConnectionWithLinkAdditions,
  number: number,
  state: Publication,
  comments: Comment[],
  selected: Comment,
  author: string,
  validator: string,
): Promise<string | null> {
  const byAuthor = (comment: Comment) =>
    author
      ? sameLogin(comment.author?.login, author)
      : !sameLogin(comment.author?.login, validator);
  const saved = state.evidence;
  let evidence;
  if (saved) {
    evidence = comments.find(
      (c) => c.id === saved.id && c.nodeId === saved.nodeId && byAuthor(c),
    );
  } else if (state.evidenceIntent) {
    const { after, body, deletion } = state.evidenceIntent;
    const candidates = comments.filter((c) => c.id > after && byAuthor(c));
    if (!candidates.some((c) => c.id !== selected.id)) return null;
    if (deletion !== (await commentDeletionIdentity(connection, number)))
      return null;
    const originals = await originalCommentBodies(connection, candidates);
    const matches = candidates.filter((c) => originals.get(c.nodeId!) === body);
    if (matches.length === 1) evidence = matches[0];
  }
  if (!evidence || evidence.id === selected.id) return null;
  const edit = (await sourceEdits(connection, [evidence.nodeId]))[
    evidence.nodeId!
  ];
  return saved && same(edit, saved.edit) ? null : edit.editedAt;
}

// The same immutable evidence path serves legacy briefs and body attestations.
// Save the complete publication intent and discussion/deletion frontier before
// posting, so a lost response can recover one unchanged record by identity.
async function evidenceComment(
  connection: ConnectionWithLinkAdditions,
  number: number,
  state: Publication,
  save: () => void,
  body: string,
  marker: string,
  author: string,
  validator: PlatformConventions["contractResult"],
  beforeCreate?: (comments: Comment[]) => Promise<void>,
): Promise<boolean> {
  const tracker = connection.issueTracker;
  let created = false;
  let comments = await tracker.comments(number);
  if (!state.evidenceIntent) {
    const existing = comments.filter((c) => c.body.includes(marker));
    state.evidenceIntent = {
      body,
      after: existing.length
        ? Math.min(...existing.map((c) => c.id)) - 1
        : Math.max(
            0,
            ...comments
              .filter((c) =>
                author
                  ? sameLogin(c.author?.login, author)
                  : !sameLogin(c.author?.login, validator.author),
              )
              .map((c) => c.id),
          ),
      deletion: await commentDeletionIdentity(connection, number),
    };
    save();
  }
  if (
    state.evidenceIntent.body !== body ||
    (!state.evidence &&
      state.evidenceIntent.deletion !==
        (await commentDeletionIdentity(connection, number)))
  )
    return hold(
      "Evidence publication intent or deletion history changed; do not reconstruct missing evidence",
    );
  if (!state.evidence) {
    let candidates = comments.filter(
      (c) =>
        c.id > state.evidenceIntent!.after &&
        (author
          ? sameLogin(c.author?.login, author)
          : !sameLogin(c.author?.login, validator.author)),
    );
    if (candidates.some(isRunComment)) {
      // A wait report may land after the saved frontier while evidence identity
      // reads are held. Authenticate its original mutable role before excluding
      // it; edited evidence that merely resembles a report remains protected.
      const protectedIds = await contractEvidence(
        connection,
        validator,
        isRunComment,
      )(number, comments);
      candidates = candidates.filter(
        (c) => !isRunComment(c) || protectedIds.has(String(c.id)),
      );
    }
    if (candidates.length > 1 || candidates.some((c) => c.body !== body))
      return hold(
        "Evidence publication has conflicting or edited records after its saved frontier",
      );
    if (!candidates.length) {
      await beforeCreate?.(comments);
      await postResultComment(tracker, number, { comment: body, marker });
      created = true;
      comments = await tracker.comments(number);
      candidates = comments.filter(
        (c) =>
          c.id > state.evidenceIntent!.after &&
          c.body === body &&
          (author
            ? sameLogin(c.author?.login, author)
            : !sameLogin(c.author?.login, validator.author)),
      );
    }
    if (candidates.length !== 1)
      return hold(
        "Evidence publication has no unique configured-author identity",
      );
    const evidence = candidates[0];
    const edit = (await sourceEdits(connection, [evidence.nodeId]))[
      evidence.nodeId!
    ];
    if (edit.id !== `created:${evidence.nodeId}`)
      return hold(
        "Existing evidence was edited before its exact publication checkpoint",
      );
    state.evidence = {
      id: evidence.id,
      nodeId: evidence.nodeId!,
      body: evidence.body,
      edit,
      url: evidence.url,
    };
    save();
  }
  const evidence = comments.find((c) => c.id === state.evidence!.id);
  if (
    !evidence ||
    evidence.body !== state.evidence!.body ||
    (author && !sameLogin(evidence.author?.login, author)) ||
    !same(
      (await sourceEdits(connection, [evidence.nodeId]))[evidence.nodeId!],
      state.evidence!.edit,
    )
  )
    return hold(
      "Legacy evidence was deleted or edited; never reconstruct it from a report",
    );
  return created;
}
