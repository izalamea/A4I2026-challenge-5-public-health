"""County mobile clinic broker (one county per session, chosen when it starts): a planner, an auditor and a communicator.

    coordinator (LlmAgent, talks to the outreach lead)
     ├─ tools: tract_profile, regional_illness_trend, air_quality_summary
     ├─ managed MCP: Google's BigQuery MCP server (read-only tools) for ad-hoc data questions
     └─ transfers to: clinic_plan_pipeline (sub-agent, so every agent's events are visible)
          └─ SequentialAgent
               ├─ LoopAgent (max 3 rounds)
               │    ├─ planner      writes state["plan"]          reads state["audit_feedback"]
               │    └─ auditor      reads state["plan"]           writes audit_report / audit_feedback / audit_verdict
               ├─ site_scout        reads state["plan"], finds parking spots (Google Places)  writes state["sites"]
               ├─ communicator      reads state["plan"], state["sites"]           writes state["flyer"]
               └─ clinic_plan_assembler   plain code, no model: plan + trace + audit + flyer -> Clinic Plan

Five model agents (coordinator, planner, auditor, site_scout, communicator). Why not one:
  * The auditor sees race/ethnicity data the planner is forbidden to use, so it cannot share the
    planner's context. Planner and auditor both run with include_contents="none": each sees only
    its own instruction and the state keys it is given. The planner only ever receives the
    auditor's race-free feedback_for_planner.
  * The auditor's instructions (hedge, cite, refuse) contradict the communicator's (warm, plain,
    sixth-grade reading level, English and Spanish).
"""

from typing import AsyncGenerator

from google.adk.agents import BaseAgent, LlmAgent, LoopAgent, SequentialAgent
from google.adk.agents.invocation_context import InvocationContext
from google.adk.events import Event
from google.adk.events.event_actions import EventActions
from google.genai import types
from google.adk.agents.callback_context import CallbackContext
from google.adk.agents.readonly_context import ReadonlyContext
from google.adk.tools.mcp_tool import McpToolset, StreamableHTTPConnectionParams
import google.auth
import google.auth.transport.requests
import os

from .counties import county as county_for
from .tools import (
    air_quality_summary,
    equity_audit,
    find_parking_sites,
    pick_stops,
    record_audit,
    regional_illness_trend,
    score_tracts,
    tract_profile,
)

MODEL = "gemini-3.6-flash"

# The lab project's Gemini quota (tokens per minute) is shared by the whole team. Retry with
# backoff on 429/5xx, so a busy minute slows a run down instead of failing it.
RETRY = types.GenerateContentConfig(
    http_options=types.HttpOptions(
        retry_options=types.HttpRetryOptions(
            attempts=6, initial_delay=3.0, max_delay=40.0, exp_base=2.0,
            http_status_codes=[429, 500, 502, 503, 504],
        )
    )
)

# --------------------------------------------------------------------------- managed MCP server
# Google's managed remote BigQuery MCP server (enabled with the BigQuery API). Read-only tools
# only: execute_sql (the one tool that can write) is deliberately left out.
_bq_creds = None


def _bq_mcp_headers(_ctx: ReadonlyContext) -> dict[str, str]:
    """Fresh OAuth token on every request; access tokens expire after an hour."""
    global _bq_creds
    if _bq_creds is None:
        _bq_creds, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/bigquery"])
    if not _bq_creds.valid:
        _bq_creds.refresh(google.auth.transport.requests.Request())
    return {"Authorization": f"Bearer {_bq_creds.token}",
            "x-goog-user-project": os.environ["GOOGLE_CLOUD_PROJECT"]}


bigquery_mcp = McpToolset(
    connection_params=StreamableHTTPConnectionParams(url="https://bigquery.googleapis.com/mcp"),
    tool_filter=["execute_sql_readonly", "get_table_info", "list_table_ids", "get_dataset_info"],
    header_provider=_bq_mcp_headers,
)


def _start_plan(callback_context: CallbackContext):
    """Copy the coordinator's request into state, and clear the last run's results."""
    text = ""
    if callback_context.user_content and callback_context.user_content.parts:
        text = " ".join(p.text or "" for p in callback_context.user_content.parts).strip()
    callback_context.state["plan_request"] = text or "Plan next month's four Saturday stops."
    callback_context.state["audit_feedback"] = ""
    callback_context.state["audit_report"] = ""
    callback_context.state["previous_audit_report"] = ""
    callback_context.state["last_audit"] = None
    callback_context.state["sites"] = ""
    callback_context.state["audit_verdict"] = "not audited"
    callback_context.state["audit_rounds"] = 0
    callback_context.state["trace"] = []
    return None


def _set_project(callback_context: CallbackContext):
    """Fill in the project and the session's county before any instruction is rendered.

    The UI starts a session with state {"county_fips": "17031"}; everything else comes from
    counties.py, so a client cannot point the agent at an arbitrary dataset. Sessions without a
    county (or with an unknown one) get the default, Fulton.
    """
    st = callback_context.state
    st["project_id"] = os.environ["GOOGLE_CLOUD_PROJECT"]
    c = county_for(st.get("county_fips"))
    if st.get("county_fips") != c["fips"]:
        st["county_fips"] = c["fips"]
    if st.get("county_name") != c["label"]:
        st["county_name"] = c["label"]
        st["dataset"] = c["dataset"]
        st["county_notes"] = "\n".join(f"- {n}" for n in c["notes"]) or "- None beyond the general limits."
    return None


def _log_plan(callback_context: CallbackContext):
    """Append each plan version to state["trace"] for the front end."""
    trace = list(callback_context.state.get("trace", []))
    trace.append({"agent": "planner", "round": len([t for t in trace if t["agent"] == "planner"]) + 1,
                  "action": "proposed" if not trace else "revised",
                  "plan": callback_context.state.get("plan", "")})
    callback_context.state["trace"] = trace
    return None


planner = LlmAgent(
    name="planner",
    model=MODEL,
    generate_content_config=RETRY,
    include_contents="none",
    description="Ranks the county's census tracts and picks the Saturday stops for the mobile clinic van.",
    instruction="""You plan where {county_name}'s single mobile clinic van parks on Saturdays.
The van has a nurse practitioner, a blood-pressure cuff and a glucometer. It sees about 40 people a stop.

Request from the outreach lead: {plan_request}

Feedback from the auditor on your previous plan (empty on the first round): {audit_feedback?}

How to plan:
1. Call pick_stops. Defaults: 4 stops, at least 5 km apart, need_weight 0.5, age_weight 0.
2. If there is auditor feedback, act on it: for example raise age_weight (try 0.3) if older
   residents are under-reached, or pass exclude_geo_ids for tracts it rejected. Say what you changed.
3. You may call score_tracts to look at alternatives.

You do NOT have demographic data on race or ethnicity, and you must never ask for or use it.

Output the plan in this exact shape, and nothing else:
PLAN (round N)
Rule used: <the rule string from pick_stops>
Changed from last round: <what you changed and why, or "first round">
Stops:
1. <geo_id> - ~<approx_uninsured_people> uninsured adults, <pct_uninsured>% uninsured (18-64), <pct_no_vehicle>% no car, <pct_age_65_plus>% aged 65+, <km_to_safety_net> km to a clinic that takes uninsured patients. Why: <one sentence>
(one line per stop)
Scale: census tract; health rates are modeled estimates; distances are straight-line to federal sites only.
STOP_IDS: <comma-separated geo_ids>
""",
    tools=[pick_stops, score_tracts],
    output_key="plan",
    after_agent_callback=_log_plan,
)

auditor = LlmAgent(
    name="auditor",
    model=MODEL,
    generate_content_config=RETRY,
    include_contents="none",
    description="Audits the plan against demographics the planner was not allowed to use.",
    instruction="""You are the equity auditor for a county mobile clinic plan. You did not write the
plan and you are not here to defend it. Be skeptical, cite numbers, and hedge where the data is weak.

The plan to audit:
{plan}

Your audit of the PREVIOUS round's plan (empty on the first round):
{previous_audit_report?}

Steps:
1. Take the tract IDs from the STOP_IDS line and call equity_audit with them.
2. Compare the plan with the county on: uninsured share, no-vehicle share, age 65+ share,
   income, and race/ethnicity.
3. Decide:
   - REJECT if the plan reaches a vulnerable group clearly less than the county does
     (for example a lower 65+ share than the county), or lands somewhere the needs data does not
     support. Only reject for something the planner can fix.
   - APPROVE otherwise, stating any remaining trade-offs plainly.
   - If equity_audit returns vs_previous_plan, you MUST include a section titled
     "What this revision gained and what it cost", built from it: each change with previous and
     new values, and every dropped tract named with its numbers. Compare with the PREVIOUS PLAN,
     not only with the county: what got better, and what got worse (for example a lower uninsured share, fewer
     people reached, a lower no-vehicle share, or a high-need tract that was dropped, named with
     its numbers). A revision that fixes one gap by opening another is a trade-off: say it in a
     section called "What this revision gained and what it cost". Approving is fine; hiding the
     cost is not.
4. Call record_audit exactly once with:
   - verdict: "approve" or "reject"
   - report_for_humans: the full audit with the numbers, including race/ethnicity, the comparison
     with the previous round if there was one, plus the caveats (ACS sample estimates; missing
     income data). Call uninsured figures "uninsured adults aged 18-64", never "residents".
   - feedback_for_planner: concrete changes in terms the planner may act on: age, vehicle access,
     distance, uninsured, spacing, or tract IDs to drop. NEVER mention race or ethnicity here:
     the planner is forbidden to use it. Leave empty when approving.
5. Then reply with one line: "AUDIT: approved" or "AUDIT: rejected - <one-line reason>".
""",
    tools=[equity_audit, record_audit],
)

plan_and_audit = LoopAgent(
    name="plan_and_audit",
    description="Planner proposes, auditor approves or sends it back. At most 3 rounds.",
    sub_agents=[planner, auditor],
    max_iterations=3,
)

site_scout = LlmAgent(
    name="site_scout",
    model=MODEL,
    generate_content_config=RETRY,
    include_contents="none",
    description="Picks where in each approved neighborhood to park the van.",
    instruction="""The neighborhoods (census tracts) for the mobile clinic are chosen. Your job is the
next step: where in each one to park the van on a Saturday. Many residents have no car, so the
spot must be somewhere people already know and can walk to.

The approved plan:
{plan}

Auditor's verdict: {audit_verdict?}

For EACH tract in the STOP_IDS line, call find_parking_sites. Then pick:
- a recommended spot and one backup AT A DIFFERENT ADDRESS. Candidates come ranked best-first
  by site_score, which already weighs the kind of place (library, then community center, then
  school, then place of worship) against walking distance and the nearest bus stop. Take the
  first suitable one. Skip places that are clearly not public-facing (corporate training centers, private
  offices). If nothing within walking distance fits, call it again with radius_m=2500 and say so.
- Never invent a place or an address: use only what the tool returned.

Output exactly this, and nothing else:
WHERE TO PARK
<geo_id>: <name>, <address> (<kind>; <km_from_tract_center> km from the neighborhood center; bus stop <km_to_nearest_transit_stop> km). Backup: <name>, <address>. Why: <one plain sentence>
(one line per tract)
Check before booking: whether the lot sits on a highway or busy road, sidewalk access, Saturday
access, and the site's permission. Distances are straight-line, not walking routes.
Place data: Google Maps.
""",
    tools=[find_parking_sites],
    output_key="sites",
)

communicator = LlmAgent(
    name="communicator",
    model=MODEL,
    generate_content_config=RETRY,
    include_contents="none",
    description="Writes the plain-language flyer residents will read.",
    instruction="""You write flyers for neighbors, not for professionals. Warm, plain words, short
sentences, sixth-grade reading level. No statistics jargon, no percentages, no "census tract",
no talk of race or ethnicity, nothing about anyone's individual health.

The final plan (for which neighborhoods and why):
{plan}

Auditor's verdict: {audit_verdict?}

Where the van will park (use these names and addresses; never invent one):
{sites?}

Write one short flyer, first in English, then in Spanish:
- free health check-ups: blood pressure and blood sugar, with a nurse
- no insurance needed, no appointment needed, free
- a "Where" list with each stop's place name and address from above, with [date] and [time]
  placeholders because the calendar is not set yet
- one friendly sentence on why the van is coming to their neighborhood (people here live far from a
  free clinic and many don't have a car), without numbers

Format:
FLYER (English)
...
FLYER (Español)
...
""",
    output_key="flyer",
)

_LIMITS = """- Health rates are CDC PLACES modeled estimates, not counts. Tracts a point or two apart may be the same.
- Uninsured figures cover adults aged 18-64 only (Medicare covers most people over 65).
- Distances are straight-line km to federally recognized sites only. Free and county clinics are
  not in any national list, so the real nearest option may be closer.
- Transport means households without a car, not whether people can get a ride.
- Respiratory illness trends cover a multi-county region and cannot describe a neighborhood.
- The plan chooses where the van goes, not which Saturday each stop gets."""


class ClinicPlanAssembler(BaseAgent):
    """Not a model: assembles the four-part Clinic Plan from shared state, the same way every time.

    Kept as code on purpose. Formatting needs no judgment, and an LLM here would be an agent a judge
    could delete without the answer getting worse.
    """

    async def _run_async_impl(self, ctx: InvocationContext) -> AsyncGenerator[Event, None]:
        st = ctx.session.state
        rounds = st.get("audit_rounds", 0)
        verdict = st.get("audit_verdict", "not audited")
        steps = []
        for t in st.get("trace", []):
            if t["agent"] == "planner":
                steps.append(f"- Round {t['round']}: planner {t['action']} a plan.")
            else:
                why = f" Feedback to planner: {t['feedback_for_planner']}" if t.get("feedback_for_planner") else ""
                steps.append(f"- Round {t['round']}: auditor **{t['action']}** it.{why}")
        warning = "" if verdict == "approved" else (
            f"\n**Warning: the auditor did not approve this plan after {rounds} round(s).**\n")
        notes = st.get("county_notes", "")
        limits = _LIMITS + ("\n" + notes if notes and not notes.startswith("- None") else "")
        text = f"""## Clinic Plan: {st.get("county_name", "Fulton County, GA")} mobile clinic

### 1. Where the van goes
{st.get("plan", "(no plan)")}

### 2. How the plan was made
{rounds} round(s); final verdict: **{verdict}**.{warning}
{chr(10).join(steps)}

### 2b. Where to park
{st.get("sites", "(no sites)")}

### 3. Who this plan lands on (equity audit)
{st.get("audit_report", "(no audit)")}

### 4. What we could not tell you
{limits}

### 5. The flyer for the neighborhood
{st.get("flyer", "(no flyer)")}
"""
        ctx.session.state["clinic_plan"] = text  # also returned as an event below
        yield Event(
            invocation_id=ctx.invocation_id,
            author=self.name,
            branch=ctx.branch,
            content=types.Content(role="model", parts=[types.Part(text=text)]),
            actions=EventActions(state_delta={"clinic_plan": text}),
        )


clinic_plan_assembler = ClinicPlanAssembler(
    name="clinic_plan_assembler",
    description="Assembles the Clinic Plan from state. Plain code, no model.",
)

clinic_plan_pipeline = SequentialAgent(
    name="clinic_plan_pipeline",
    description=("Makes or revises the mobile clinic's Saturday plan for the session's county: a planner and an "
                 "independent equity auditor iterate, then a flyer is written and the Clinic Plan assembled. "
                 "Transfer here whenever the outreach lead wants a plan or a change to one."),
    sub_agents=[plan_and_audit, site_scout, communicator, clinic_plan_assembler],
    before_agent_callback=_start_plan,
)

root_agent = LlmAgent(
    name="coordinator",
    model=MODEL,
    generate_content_config=RETRY,
    description="Planning assistant for a county mobile clinic outreach lead.",
    instruction="""You help the outreach lead at the {county_name} health department decide
where the single mobile clinic van parks on Saturdays, and why. You plan PLACES (census tracts),
never people: you do not screen, triage or advise anyone about their health.

- To make or change a plan, transfer to clinic_plan_pipeline. It runs a planner, an independent
  equity auditor and a flyer writer, then shows them the assembled Clinic Plan.
- This conversation is about {county_name} only (census tract IDs start with {county_fips}). If
  they ask about another county, say they can pick it by starting a new conversation.
- For one neighborhood (an 11-digit census tract ID), use tract_profile.
- For COVID, flu or RSV, use regional_illness_trend.
- For air pollution, use air_quality_summary.
- For any other data question (for example "how many tracts are more than 10 km from a safety-net
  clinic?" or "which clinics are open the most hours?"), use the BigQuery tools (execute_sql_readonly,
  get_table_info, list_table_ids) on the dataset `{project_id}.{dataset}` (and no other). Tables: burden_tracts,
  tract_access, care_sites, care_sites_state, shortage_areas, shortage_facilities, disease_weekly,
  exposure_tracts, and the view van_need_v1. Look at a table's schema with get_table_info before
  querying it. Never query race or ethnicity: that is the auditor's job, not yours.
- To explain the current plan, use what is below.

Known data gaps for {county_name}; mention the relevant one when a question runs into it:
{county_notes}

Latest plan: {plan?}
Latest audit report: {audit_report?}

Rules that matter more than sounding helpful:
- Always say what scale a number describes: census tract, a 12 km grid (air), or the multi-county
  Health Service Area (illness trends). Never present a multi-county illness number as being about a
  neighborhood. Say how old the latest illness week is, and call it out if it is more than a month
  before today.
- Air pollution barely varies across the county (12 km grid); do not use it to choose between
  neighborhoods.
- Health rates are modeled estimates, not counts. Distances are straight-line to federal sites only.
- Uninsured figures (pct_uninsured, approx_uninsured_people) count adults aged 18-64 only. Say
  "uninsured adults aged 18-64", never "uninsured residents".
- If the data cannot answer a question, say so and say what public data would answer it. Never
  suggest using individual patient records.
- Be concise. They are busy.
""",
    tools=[tract_profile, regional_illness_trend, air_quality_summary, bigquery_mcp],
    sub_agents=[clinic_plan_pipeline],
    before_agent_callback=_set_project,
)
