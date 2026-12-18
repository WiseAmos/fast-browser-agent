import type { SemanticStep } from "./planner.ts";
import type { GoalVerification } from "./types.ts";

export interface BenchTask {
  name: string;
  path: string;
  goal: string;
  steps: SemanticStep[];       // semantic intent; planner binds refs
  expectExtract?: Record<string, string>; // substring checks
  verify: GoalVerification; // independent proof of done (anti false-done)
}

export const TASKS: BenchTask[] = [
  {
    name: "search+extract", path: "/search",
    goal: "Search for shoes and extract the first result",
    verify: { text: "Results for shoes", extracted: { top: "Result Alpha" } },
    steps: [
      { do: "fill", target: { role: "searchbox", name_contains: "Search" }, text: "shoes", assertValue: "shoes" },
      { do: "click", target: { role: "button", name_contains: "Search" } },
      { do: "wait_for", waitText: "Results for shoes" },
      { do: "extract", target: { role: "link", name_contains: "Result Alpha" }, into: "top" },
    ],
    expectExtract: { top: "Result Alpha" },
  },
  {
    name: "form-fill", path: "/form",
    goal: "Create an account for Alex",
    verify: { text: "Account created for Alex" },
    steps: [
      { do: "fill", target: { role: "textbox", name_contains: "Name" }, text: "Alex", assertValue: "Alex" },
      { do: "fill", target: { role: "textbox", name_contains: "Email" }, text: "alex@example.com" },
      { do: "fill", target: { role: "textbox", name_contains: "City" }, text: "Singapore" },
      { do: "click", target: { role: "checkbox", name_contains: "Subscribe" } },
      { do: "click", target: { role: "button", name_contains: "Create account" } },
      { do: "wait_for", waitText: "Account created for Alex" },
    ],
  },
  {
    name: "multi-step-flow", path: "/flow",
    goal: "Book the Pro plan for 2026-12-20",
    verify: { text: "Booking confirmed" },
    steps: [
      { do: "click", target: { role: "button", name_contains: "Choose Pro plan" } },
      { do: "fill", target: { role: "textbox", name_contains: "Date" }, text: "2026-12-20" },
      { do: "click", target: { role: "button", name_contains: "Continue" } },
      { do: "click", target: { role: "button", name_contains: "Confirm booking" } },
      { do: "wait_for", waitText: "Booking confirmed" },
    ],
  },
  {
    name: "dynamic-delay", path: "/dynamic",
    goal: "Load the report and extract revenue",
    verify: { text: "Quarterly revenue", extracted: { revenue: "$4.2M" } },
    steps: [
      { do: "click", target: { role: "button", name_contains: "Load report" } },
      { do: "wait_for", waitText: "Quarterly revenue" },
      { do: "extract_text", waitText: "Quarterly revenue", into: "revenue" },
    ],
    expectExtract: { revenue: "$4.2M" },
  },
  {
    name: "modal-dialog", path: "/modal",
    goal: "Rename the workspace to Falcon",
    verify: { text: "Workspace renamed to Falcon" },
    steps: [
      { do: "click", target: { role: "button", name_contains: "Rename workspace" } },
      { do: "fill", target: { role: "textbox", name_contains: "New name" }, text: "Falcon" },
      { do: "click", target: { role: "button", name_contains: "Save name" } },
      { do: "wait_for", waitText: "Workspace renamed to Falcon" },
    ],
  },
];
