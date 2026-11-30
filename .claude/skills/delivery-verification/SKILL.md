---
name: delivery-verification
description: Use before handing work over on Request Tracking (deliver, or an ops agent answering done). Check the result yourself on the running product against every acceptance criterion and write the verification as "where checked + what seen", one line per criterion, as RT's deliver rules require.
---

# Delivery verification: where checked + what seen

## The rule
A delivery on Request Tracking always says what was checked and what was seen. `deliver` with a `verification` and no
`partner_check` closes the request as done (in_progress -> accepted) without anyone accepting it, so the
verification is the acceptance. The ops agent's `done` is held to the same rule: a `done` with nothing verified goes
back to the project session.

## Steps
1. Read the acceptance criteria (`get_request`). If there are none, use the request's expected behaviour as the
   criteria and say so.
2. Check each criterion on the running product: open the site or page, call the API, or read the record through the
   project's console. A unit test passing is not a check of the live product.
3. Write one line per criterion: `<where checked> -> <what was seen>`, e.g.
   `Trang đơn hàng bàn B12 (bảng quản trị) -> 3 phiếu đã in, giờ in 10:42`.
4. A criterion you could not check yourself (the partner's device or hardware, their accounts or real data, sign-off
   on wording or look) goes to `partner_check` as steps they can follow; the request then waits in delivered.
5. A change the requester can see on screen carries screenshots: `upload_link`, then `attachment_ids` with a `note`
   saying what to look at.
6. Before `deliver`, match every acceptance criterion with its concrete evidence (tool output, coverage figure, list of
   still-unverified questions) and deliver only when each criterion has passing evidence. A criterion with no evidence,
   or with failing evidence, is not delivered: gather it, fix it, or `set_waiting`. (RT-1676: deliveries missing
   evidence were reopened.)
7. Attach the test report (`tests`) when tests were run; record failures honestly.

## The deliver call
- `solution`: what was changed (or "checked, nothing needed changing").
- `result`: the outcome first, in one or two sentences, and where it is live; the owner reads a 1-2 line digest.
- `verification`: the per-criterion lines from step 3.
- `partner_check`: only what the partner alone can check.
- After a feature or fix: `handover_project` with the refreshed brief, console tool list and current key.

## Do not
- Do not write "đã kiểm tra" without saying where and what was seen.
- Do not claim a check you did not run, or turn an inference into a seen result.
- Do not paste keys, tokens, passwords or customer personal data into verification, comments or screenshots.
- Do not deliver while any criterion lacks passing evidence, or when one failed: fix it, or `set_waiting` with the reason and options.

## Related tools
`get_request`, `deliver`, `confirm_delivery`, `upload_link`, `delivery_files`, `test_results`, `set_waiting`,
`handover_project`.
