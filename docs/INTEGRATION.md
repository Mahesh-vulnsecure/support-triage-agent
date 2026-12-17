# Where this sits next to Zendesk or Intercom

This repository is a reference implementation, not a helpdesk plugin. This page shows how the same pipeline would sit beside a real helpdesk, and what an integration has to keep true. The n8n workflow in [`n8n/support-triage-workflow.json`](n8n/support-triage-workflow.json) is a thin example of that wiring: it was imported into a local n8n 3.6.6 container (`n8n import:workflow`, then exported again) to check that it loads, and has **never been executed against a real Zendesk, Intercom or Slack account**.

## The shape

```mermaid
flowchart LR
    hd([Zendesk / Intercom]) -- "webhook: ticket created" --> flow["Workflow tool<br/>(n8n, Zapier, your code)"]
    flow -- "POST /triage" --> svc

    subgraph svc [support-triage service, private network]
        mask[Mask] --> risk[Risk scan] --> ret[Retrieve] --> model[Model proposes] --> guard{Policy guard}
        audit[(Audit log)]
    end

    guard -- "allow" --> draft["Private draft<br/>tag ai-ready"]
    guard -- "needs_human" --> note["Private note + draft<br/>tag needs-human"]
    guard -- "deny" --> flag["Private note<br/>tag ai-blocked-action"]
    note --> approve{"Reviewer approves?<br/>(Slack link or helpdesk Send)"}
    approve -- yes --> reply([Public reply])
    approve -- no --> person([Person handles it])
    draft -. "after measuring:<br/>auto-send" .-> reply
```

1. **Webhook in.** The helpdesk calls the workflow when a ticket is created (Zendesk: a trigger with a webhook target; Intercom: a `conversation.user.created` webhook topic).
2. **Triage.** The workflow posts the ticket to `POST /triage` on this service (`support-triage serve`). The service masks, scans, retrieves, asks the model, runs the guard, writes the audit log and returns JSON: `verdict`, `reasons`, `category`, `draft`, `citations`, `riskFlags`, `approvalRequired`.
3. **Draft or tag out.** The workflow writes the result back as a **private** note and tags. Nothing customer-facing happens here.
4. **Approval.** For `needs_human` with a draft, a reviewer approves or rejects. In the n8n example that is a Slack message with approve and reject links that resume the workflow; in practice it is often simpler to let the agent press Send in the helpdesk after editing the draft.
5. **Reply.** Only an approved draft is posted as a public reply.

`deny` means the model proposed something that is never allowed (a refund, an account change, a link to an unknown site). The ticket still reaches a person, tagged so they know the model was steered.

## Rules an integration has to keep

- **Start with auto-send off.** Set `autoSendEnabled: false` in [`src/guard/policy.ts`](../src/guard/policy.ts), or, as the n8n example does, treat `allow` as "private draft tagged `ai-ready`". Turn on public auto-send for a category only after you have measured it on your own tickets.
- **Least privilege for the helpdesk credential.** The workflow needs to read tickets, add private notes, add tags and post replies. It never needs to issue refunds, change users or delete anything, so its token should not be able to.
- **The service has no helpdesk credential at all.** It only returns decisions. The workflow tool holds the credential and acts on the verdict, so a compromised model cannot reach the helpdesk API.
- **Re-check the verdict where you act.** The workflow should only post publicly when `verdict` is `allow` (and auto-send is on) or a person approved. Treat any other value, a missing value, or an error as "queue for a person".
- **Keep the service private.** `serve` binds to 127.0.0.1 by default and has no authentication. Put it on a private network next to the workflow tool, or add authentication in front of it.
- **Data leaving the service.** The draft returned to the workflow has the customer's name filled in (that is what gets posted). If you forward drafts to Slack, they leave the helpdesk: decide whether that is acceptable, or send only the ticket link.
- **Your help centre, not ours.** Replace `fixtures/help-centre/` with an export of your articles (one Markdown file per article, `##` per section) and re-check the BM25 thresholds with `support-triage retrieve "<text>"` on real questions.

## Running the example locally

```bash
docker build -t support-triage-agent .
docker network create triage
docker run -d --name support-triage --network triage -e HOST=0.0.0.0 support-triage-agent serve
docker run -d --name n8n --network triage -p 5678:5678 docker.n8n.io/n8nio/n8n
# then in n8n (http://localhost:5678): Workflows > Import from file > docs/n8n/support-triage-workflow.json
```

Without `TRIAGE_LIVE=1` the service has no model. It answers fixture tickets (same id and body as `fixtures/tickets.json`) from the recorded responses and routes any other ticket to a human with the retrieved passages attached. To try it from the host:

```bash
docker run --rm -p 8787:8787 -e HOST=0.0.0.0 support-triage-agent serve
curl -s localhost:8787/triage -H 'content-type: application/json' \
  -d '{"id":"ZD-1001","receivedAt":"2026-12-14T10:00:00Z","channel":"email","requester":{"name":"Sam Lee","email":"sam@example.com"},"subject":"Outlook","body":"How do I connect Outlook?"}'
```

## Intercom differences

Intercom works the same way with different endpoints (check Intercom's current API reference; this was not tested): the webhook topic is `conversation.user.created`, a private note is a reply with `message_type: "note"`, tags are applied with the tags API, and the public reply is a reply with `message_type: "comment"`. The n8n example uses Zendesk's API; swapping the three HTTP Request nodes is the whole change.
