# UI variants

Put the variants on one route so the owner can switch while looking at
the same task and data. Build three by default, at most five.

## Pick the host

Use the existing page whenever the work fits inside it, even for a new
section or a step in a flow. Keep its header, navigation, data fetching,
route parameters and authentication. Swap only the part under discussion.

If nothing fits, make a throwaway route such as `/prototype/<name>`
following the project's routing convention. Record the question, route
and number of variants in a one-line comment.

## Give each direction its own structure

Use the project's design system and realistic content at the density
the owner will encounter. Export a named component per direction. Each
can share controls while choosing its own layout, information hierarchy
and primary action.

For a dispatch screen, one design might let a coordinator drag deliveries
onto a timeline. Another starts with a map and groups stops into routes.
A third leads with exceptions and suggests the next decision. If the
drafts all start from the same grid, rebuild one around a different action.

## Wire one switcher

Read `?variant=` from the URL, defaulting to `A`. Pass the same data to
the selected component. Place the switcher where shared UI lives.

- Fix a small, visually distinct bar at the bottom centre. Put a label
  such as `B (Map)` between previous and next arrows.
- Cycle in either direction with wraparound. Bind the left and right
  arrow keys too, leaving them alone when an `input`, `textarea` or
  `[contenteditable]` has focus.
- Update the search parameter through the project's router. Each choice
  must survive a reload and open from a shared link.
- Hide the bar in production builds with
  `process.env.NODE_ENV !== 'production'` or its equivalent.

Give the owner one project command to start it, the URL and the variant
keys. When the choice settles, build the chosen design or combination
in the real page, giving it a real route if needed.
