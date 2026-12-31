---
name: tdd
description: Use when building a feature or fixing a bug test-first, when the owner asks for TDD or when writing integration tests.
---

Work in vertical slices. Each cycle takes one test from red to green
at one seam, through the public interface a caller uses.

## Start at the agreed seam

Take the test seams from the contract. The orchestrator settles any left
open. Record which seams you'll exercise and start there without asking
the owner to confirm them.

Use the project glossary for test and interface names. Check the reasons
in relevant ADRs against the behaviour the contract requires. If the
interface itself needs design, use `codebase-design` to decide where the
seam belongs and how much the module should hide.

## Run one cycle

1. Pick one behaviour on a critical path or in complex logic. Name the
   capability from the caller's point of view. Give the test one logical
   assertion.
2. **Red.** Write the test and run it. Watch it fail because the behaviour
   is missing or wrong. A setup error tells you nothing about the change.
3. **Green.** Write just enough implementation to make that test pass.
   Run it and check the result.
4. Choose the next slice from what this one taught you. Writing a batch
   of tests up front ties them to an imagined implementation.

For example, start with a valid cart and check that checkout returns a
confirmed Order. Get that slice green. For the next slice, try a declined
payment and check what the buyer can do next. If the contract says the
cart survives, observe it through the same cart interface the buyer uses.
The test can survive a rewrite of how checkout stores the cart.

Refactor once the slice is green. Use `review` for independent design advice.

## Check the test

Could a different implementation pass unchanged? Exercise the real call
and observe the result through its interface. For persistence, retrieve
what you created through the public read operation.

```ts
test("a new Customer can be found by ID", async () => {
  const customer = await createCustomer({ name: "Ada" });
  const found = await getCustomer(customer.id);
  expect(found.name).toBe("Ada");
});
```

A direct database query here would couple the test to storage. Assertions
on private methods, call counts or internal call order have the same
problem.

Could the expectation disagree with the code? Take it from a specification,
a worked example or a known result. For prices of 10 and 5, expect 15.
Repeating the production calculation in the assertion could repeat its bug.

## Choose substitutes

Run your own modules together. Mock only where the system meets an
external dependency such as a payment provider, clock or random source.
Prefer a test database. Substitute storage or the file system when needed.

Inject dependencies. Give each external operation its own method, such
as `getOrders(customerId)`. A mock can then return one known result.
A generic `fetch(path, options)` mock forces each test to implement
routing before it can exercise the behaviour.
