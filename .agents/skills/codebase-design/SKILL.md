---
name: codebase-design
description: Use when designing or deepening modules, choosing test seams, comparing interfaces or checking value ownership.
---

Design a **deep module** so callers get more behaviour from a smaller
interface. Use the same vocabulary in designs, tests and reviews.

## Glossary

- A **module** has one interface and an implementation. It can be a
  function, a package or a slice across several tiers.
- The **interface** is everything a caller must know. Count invariants,
  call order, errors, configuration and performance as well as types.
- The **implementation** is the code behind that interface.
- **Depth** measures behaviour available for each fact a caller must
  learn. A **deep** module hides complexity. A **shallow** module makes
  the caller learn nearly as much as the implementer. Count what callers
  need to know, regardless of lines of code.
- A **seam** is where you can vary behaviour without editing code there.
  Decide where the interface sits separately from what goes behind it.
- An **adapter** fills a role at a seam by satisfying its interface. A
  database adapter and an in-memory adapter can have very different
  implementations.
- **Leverage** is the gain for callers and tests. Each can exercise more
  behaviour through the same interface.
- **Locality** is the gain for maintainers. Knowledge, changes, fixes and
  verification concentrate in one place.

Use **module** in place of “unit”, “component” or “service”, **interface**
in place of “API” or “signature”, and **seam** in place of “boundary”.

## Design the interface

1. Apply the **deletion test**. If deleting a module makes complexity
   disappear, it was a pass-through. If the complexity spreads across
   callers, the module earns its place.
2. Move decisions callers repeat behind the interface. Try fewer methods,
   simpler parameters, injected dependencies and returned results in
   place of hidden mutations.
3. Treat the **interface as the test surface**. Callers and tests cross
   the same external seam. Keep internal seams private even when the
   module's own tests use them. If tests must reach past the interface,
   reconsider the module's shape.

For example, consider the difference between these two calls.

```ts
const eligible = selectEligibleLines(cart, rules);
const discounts = calculateDiscounts(eligible, customer);
const total = applyDiscounts(cart, discounts);
```

```ts
const total = priceCart(cart, customer);
```

The second interface gains depth if the module owns eligibility, the
order of operations and how discounts combine. If every caller still has
to prepare the cart in a particular order, the shorter call hides little.
Try changing a discount rule. Which callers and tests need to change too?

## Ownership check

For value ownership, a deferred seam or disagreement with a contract,
follow the [Ownership check](OWNERSHIP.md).

## Deepening

Classify each dependency before changing a cluster of shallow modules.

- **In-process**. Merge pure computation or in-memory state and test the
  new interface directly.
- **Local-substitutable**. Run a local stand-in such as PGlite for
  Postgres when one exists. Keep that seam internal.
- **Remote but owned**. Define a port (an interface) at the seam. Keep
  the logic in the deep module. Inject a transport adapter in production
  and an in-memory adapter in tests.
- **True external**. For a third party, inject a port and use a mock
  adapter in tests.

One adapter makes a hypothetical seam. Two make it real. Introduce a port
when both adapters have a use. For example, a pricing module might need
current exchange rates over HTTP in production and fixed rates in tests.
The port can ask for a rate in domain terms. Let the HTTP adapter handle
requests, credentials and response formats.

### Replace shallow tests

Exercise the behaviour through the deepened module's interface. When
those tests cover what the shallow modules did, delete the tests they
replace. Existing tests at the external seam should survive unchanged
where behaviour stays the same. A test that breaks when a private call
moves is a clue that it reached past the interface.

## Design it twice

When exploring alternative interfaces, show the owner the constraints,
dependency categories and a code sketch of the problem. Leave the choice
of interface open. Start at least three agents in parallel without
waiting for a reply.

Give each a separate brief with the paths, coupling, dependencies, what
belongs behind the seam and the terms here and in the project glossary.
Give each a different constraint. One gets one to three entry points,
one maximises flexibility and one makes the common call trivial. Where
transport matters, try a fourth built around ports and adapters.

Have each return the full interface, an example call, what the interface
hides, how adapters handle dependencies and where leverage is high or
thin. Show the designs one at a time. Compare depth, locality and seam
placement. Recommend the strongest design or combination and explain why.
