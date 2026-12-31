# Draft fix pull requests: design

**Intent:** let the user choose whether the pull requests that fix agents open are drafts or ready for
review. Today the brief says only "open a pull request", so each agent decides.

## Goals

- A setting `fixPullRequestsAs`: `ready for review` (the default) or `draft`. It is in the panel, labelled
  "Open fix pull requests as", below "Fix tests with", and on Orca's own settings page.
- The brief always states the choice, so an agent that opens drafts by habit is told not to.
- The setting is read at dispatch, together with the agent.

## Non-goals

- Enforcing the choice: it is an instruction to the agent.
- Changing pull requests or fixes that already exist.
- Queueing drafts: the plugin still refuses them until they are marked as ready.
- Choosing the agent's model.

## Constraints

- The rules of the brief still fit `BRIEF_LIMIT` whatever the choice.
- The domain states the choice in its own terms and does not import the settings.

## Approaches

1. **A choice of two values, stated in the brief (picked).** Fits the settings' existing selects, their
   validation and the `settings.change` message.
2. **An on/off toggle.** The same result, but needs a new control and a boolean in the message.
3. **The plugin converts the pull request to a draft afterwards.** Enforces the choice, but only after the
   pull request has notified reviewers and started CI.
