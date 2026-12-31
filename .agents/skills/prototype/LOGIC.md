# Logic demo

Make one file anyone can open by double-clicking. Inline plain HTML, CSS
and JavaScript so the file travels without a server or build step.

## Model the alternatives

Write a short visible introduction naming the model and the question.
Give each direction a plain name. Vary how the model represents the
situation, what action it offers next or how it explains a constraint.
Respect rules the owner has settled.

For example, suppose a coordinator can cancel a delivery until dispatch.
Try three ways to model cancellation.

- A schedule holds the current deliveries. Cancelling removes a delivery
  from the schedule.
- A delivery keeps its identity and changes state. The coordinator can
  still find the cancelled delivery by reference.
- A log records each event. Replaying the events shows what the
  coordinator saw at any point in the day.

Try cancelling before and after dispatch. Look up the reference, repeat
the cancellation and see what the schedule can explain. If the owner
has fixed the states, compare ways to enforce and explain the allowed
transitions within those states.

Keep the logic in a separate `<script>` block the real module could
reuse. Choose a reducer `(state, action) => state` for discrete events,
a state machine for legal transitions, pure functions for transformations
or a small object when the model owns ongoing state. The page calls the
model. Keep DOM access and button handlers in the page.

## Let the owner drive

Use the project's domain language for labels and explanations. Give
the state and controls room, with one accent colour. Arrange the page
in this order.

1. The question and a way to switch direction.
2. **Current state** as labelled fields. Refresh the whole panel after
   every click. Highlight what just changed or explain why nothing did.
3. **Free play** with a button per action. Keep these controls available
   so the owner can try actions in any order.
4. **Guided walkthroughs** with a tab per scenario. Describe the starting
   situation and what to watch for. Reset to a known state at the start.
   Make each step a button that performs the action and advances the
   walkthrough.

Run the same scenarios across directions. Include the ordinary path, an
awkward sequence and an attempted illegal action. Let the owner replay
the point where the models diverge. Open or send the file and add actions
or scenarios as new questions arise.
