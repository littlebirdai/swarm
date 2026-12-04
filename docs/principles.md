# Principles

How work is judged in every project on a line, by the people who build it and by the line that ships it. Each principle states what good looks like and why, and carries a stable id so a plan, a review or a lesson can cite it (`PR-code-2`). The prompting principles extend the project's prompting standard, cited by P-section.

This is the shared set: the principles the evidence shows in more than one project. Each project adds its own set at the path its line profile names, with ids prefixed by the project, and the line reads both. A project's file holds what is true only there, and the concrete form a shared principle takes in that project. The numbers below have gaps because a principle whose evidence sits in one project lives in that project's file.

The principles are mined from the corrections people made to agents across many sessions: each one is a rule that was asked for more than once and checked against the sessions it came from. The line keeps them current: the lessons harvest files a repeat of a principle under `lesson:<id>`, so it counts toward that principle's cause, and a new cluster proposes a new principle.

The evidence line gives how many corrections asked for the principle and the sessions they came from.

## Product

### PR-product-1 Complete and integrated

Ship the whole requested scope as part of the product, not a slice beside it. A capability is done only when a user can find and use it where they would naturally look, on each platform the product serves. It plugs into the systems the product already has instead of standing alone, and its objects are addressable, so people and the product's own agent can link to them and act on them. A backend with no way to reach it, a CLI-only path, a mockup, or an outline is not done.

Why: Work was repeatedly delivered as partial slices, CLI-only capability, or standalone bolt-ons the owner could not use.

Evidence: 40 corrections across 33 sessions (`complete-and-integrated`): swarm/417df694, union-mobile/58f81b04, -Users-ashot/b22e7a56, mail/4a53ff52, swarm/290127df, swarm/902a9235, swarm/53dfd240, swarm/74f46999, swarm/27ac54c7, union-mobile/939092bf, union-mobile-outreach/6f18639e, -Users-ashot/0869f8ac, swarm/a4c2b17f, union-mobile-outreach/509b4b48, union-mobile-outreach/b8501299, bookmark/67e9d943, swarm/619d3d49, aurora/fc51b6ab, eaiden/512528df, mail/66bc2f86, mail/b76543a3, swarm/ac884a88, swarm/378a9c20, swarm/86dc1449, swarm/fb8e21ef, union-mobile/dba303fb, swarm/1763f6a6, swarm/af02f09f, swarm/a9c5405f, swarm/f364cad2, swarm/fa8d6b6a, swarm/c760787a, swarm/b383d83d.

### PR-product-2 Simple, reliable core first

Get the core working simply and reliably before adding sophistication. Choose the simplest mechanism that does what was asked at the scale asked, and add a piece only when it gives something the existing system does not. Favor fast, predictable core interactions over ambitious features, and default to permissive behavior that picks something sensible, with customization optional rather than required. Before calling it ready, check that the whole system hangs together and keeps its complexity out of the user's way.

Why: Over-built systems and pieces that duplicate existing capability keep failing at the basics the user actually needs.

Evidence: 21 corrections across 16 sessions (`simple-reliable-core-first`): union-mobile/jx7b88a, swarm/cfdabd0a, swarm/46820e4a, swarm/14f1a996, swarm/fb8e21ef, eaiden/8b623c64, union-mobile/jx7580p, swarm/jx77tbn, union-fundraising/jx79x1p, swarm/jx7e3j5, swarm/787e408d, swarm/6339c66e, swarm/323f42e2, union-mobile/jx72823, swarm/4a7919d2, swarm/378a9c20.

### PR-product-4 Never harm live work or people

Changes and automation do not harm live work or real people. Before acting on running systems, tell a process or agent that is waiting apart from one that is dead, keep backfills and imports from looking like new activity, leave the human's screen and focus alone, make irreversible actions hard to trigger by accident, roll out migrations to every client version still deployed, and halt suspect outbound contact before investigating it.

Why: Harm to live work, a user's screen or another person cannot be undone by a later fix.

Evidence: 10 corrections across 9 sessions (`never-harm-live-work-or-people`): swarm/52d95fcf, swarm/81fa353e, swarm/19bfa707, swarm/e7b2cf97, swarm/1582c431, swarm/6faa44cb, union-mobile-outreach/f558620d, swarm/71261eae, union-mobile/ca918189.

### PR-product-6 Concepts mean what they say

Every user-facing concept does what its name plainly says. Defaults come from what the user said they want, not from a guess, and the system never moves a user's work based on what it infers. When a different use case needs other behavior, offer it as an explicit option instead of bending the concept.

Why: Users trust the UI only while its words match what it does.

Evidence: 7 corrections across 6 sessions (`concepts-mean-what-they-say`): swarm/8e292690, swarm/de3cfba6, swarm/81ef8363, union-mobile/a1803f62, swarm/jx7csbd, union-mobile/jx7b88a.

### PR-product-7 Choices show their consequences

Where a person makes a choice in the product, put what they need to decide right next to the control, with room to read it, shaped around the case they most often face. When an action changes structure, carry its effects all the way through (dependent state updates, affected agents are told) and show those effects to the person.

Why: People cannot choose well, or trust a choice, when its effects are hidden or happen elsewhere.

Evidence: 7 corrections across 4 sessions (`decisions-show-their-consequences`): swarm/80ff6c03, swarm/81ef8363, union-mobile/jx7a7ch, swarm/fb8e21ef.

### PR-product-9 Keep bespoke work productizable

When building something bespoke for one user or team, keep what you learn separable from their specifics, so it can ship as reusable product (a template, a hireable role, an optional snippet) instead of being rebuilt for the next user.

Why: Work that stays bespoke has to be rebuilt for every next user.

Evidence: 7 corrections across 6 sessions (`generalize-into-reusable-templates`): platform/6f577d34, union-mobile/4e7c1c64, swarm/jx7162g, swarm/79e02eca, swarm/98404800, swarm/891bb838.

## Code

### PR-code-1 One mechanism, one codepath

Before building, find the system that already does the job and extend it. Every variant of an action goes through one shared codepath, and new behavior builds on existing primitives instead of a parallel copy. Policy that applies across paths is enforced once, at the point all of them pass through. Results come from the general mechanism, not from per-case code or hardcoded outputs. When a mechanism replaces an old one, delete the old one.

Why: Parallel paths drift apart, and each copy fails in its own way.

Evidence: 47 corrections across 33 sessions (`one-mechanism-one-codepath`): union-mobile/bb91c041, union-mobile/2a20d3fe, -Users-ashot/b22e7a56, union-mobile/939092bf, union-mobile/0890df87, swarm/ed999385, swarm/a5b1a2fc, union-mobile-outreach/6f18639e, union-mobile-outreach/85b15576, swarm/a3dd2256, union-mobile/a9e7343d, platform/70c3cbc8, swarm/b8189b1a, union-mobile/bcfdb6e9, swarm/044a5a51, swarm/7dbfa844, swarm/jx71mm7, swarm/jx79ech, union-mobile/7551c3e8, swarm/5996141c, swarm/jx7ab41, swarm/fb8e21ef, swarm/jx7csbd, swarm/4b84ce1d, union-mobile/jx7a7ch, swarm/29e4db36, union-mobile-outreach/b82f0a83, swarm/0ac05029, swarm/2cda322f, swarm/jx7f403, swarm/c2a5c2a0, swarm/4b9b70cd, union-mobile/adfb7975.

### PR-code-2 Fix the cause so it cannot recur

When something breaks, trace it to the mechanism that produced it and change that mechanism so the failure cannot recur and the system recovers on its own; then repair the data the bug already damaged. A one-off cleanup, a retry, loosening a correct rule downstream, or another patch at the surface is not a fix. When patches pile up on one component, find out why the earlier fixes failed and redesign it at a higher level. Blame the environment only with evidence: if a comparable tool works under the same conditions, the cause is in your code.

Why: Surface patches and one-off repairs let the same failures return, and the owner repeatedly found agents building on top of something fundamentally broken.

Evidence: 44 corrections across 33 sessions (`fix-the-cause-so-it-cannot-recur`): union-mobile-outreach/281e2ac7, swarm/bd3a20e0, swarm/eac20021, swarm/71261eae, swarm/714707a5, union-mobile/dcb2cd5b, union-mobile-outreach-backend/d98a708c, union-mobile/0890df87, swarm/a5b1a2fc, -Users-ashot/b22e7a56, union-mobile-outreach/4ae73c82, union-mobile/a1803f62, -Users-ashot--swarm/b6168064, swarm/jx77ps4, swarm/jx729jd, swarm/jx7ex0x, swarm/81fa353e, swarm/9f5f5126, swarm/6c146c5e, swarm/6d66a45e, union-mobile/jx7b88a, swarm/jx7b4ff, union-mobile/ef6841cf, union-mobile/jx763br, union-mobile/6d5f7455, swarm/39d41cbf, swarm/53fedb97, union-mobile-outreach/4723bdce, swarm/fb2f80ed, swarm/7f5fcb2f, swarm/b83ab0ac, swarm/ca8c862a, swarm/57c83dab.

### PR-code-4 Fix the class, not the instance

Treat a reported defect as one example of a class. Fix it at the shared source, then find and fix every other place with the same defect, without waiting to be shown each one. Keep the sweep to that defect class: it does not license unrelated changes.

Why: Fixing only the instance shown leaves its siblings broken and makes the human file each one by hand.

Evidence: 22 corrections across 19 sessions (`fix-the-class-not-the-instance`): swarm/eacfd299, swarm/de0bf5b1, swarm/699d5248, swarm/jx76124, union-mobile/jx7016r, swarm/cfdabd0a, swarm/619d3d49, swarm/b06ea6c5, swarm/872d70ac, union-mobile/bcfdb6e9, union-mobile/b41bf2b5, swarm/b2ada11b, swarm/59ea2ca6, swarm/4d9e2fbb, swarm/9e413736, swarm/ba632362, union-mobile/cd59730c, union-mobile/d989885e, union-mobile/ad50cd72.

### PR-code-5 Prove before you spread

Changes to shared infrastructure, migrations and known-fragile areas are finished in full but rolled out conservatively. Try one instance before the fleet, show with integration and stress tests that nothing regresses and that every client converges to the same state, and keep sessions isolated so one cannot break another. Any job that writes state is idempotent: a rerun updates what it already created and writes nothing when nothing changed.

Why: These changes reach every user and session at once, so a regression is broad and hard to unwind.

Evidence: 13 corrections across 12 sessions (`careful-with-shared-and-fragile`): swarm/9a114468, swarm/724d7618, swarm/57cdbdc9, swarm/30f7f14e, -Users-ashot-src/dcb2ee9a, swarm/616fbff1, union-mobile/bcfdb6e9, union-mobile-outreach/5adcd1a2, union-mobile-outreach/281e2ac7, union-mobile/jx74111, swarm/babb997b, swarm/98ca1dc2.

## Design

### PR-design-1 Lead with the essence

A surface leads with the essence of what is happening for the person who uses it: a calm summary with few elements and few numbers, where every item earns its place and each fact appears once. Collapse or drop low-value and repetitive events, and keep internal machinery out of view. Put detail behind progressive disclosure that drills from the summary down to the raw records. If a design is confusing at its core, rethink it from the top rather than patching it, because tweaks leave the underlying model as it was.

Why: Operator pages repeatedly came back both overloaded and uninformative, and patching them did not fix the underlying model.

Evidence: 99 corrections across 57 sessions (`essence-first-surfaces`): swarm/084db220, swarm/3bf087ae, swarm/4dfba4c5, swarm/d86935cc, swarm/743fc3d3, swarm/f3ccd01f, swarm/74bc85f4, swarm/ca4e3cf0, union-mobile-outreach/281e2ac7, union-mobile/3a9a43dd, mail/f697df4e, mail/4521d6f2, mail/27c9bbb2, family/9d308f48, swarm/466dbf0a, swarm/2a0909a7, swarm/916135f7, union-mobile/52e3266a, union-mobile/jx7b88a, swarm/fb8e21ef, swarm/jx7csbd, swarm/c26c9845, swarm/db2088f5, union-mobile-outreach/ed62e218, swarm/jx76jc2, swarm/be5f2068, swarm/13238939, swarm/4a0f40fd, swarm/56715870, swarm/jx75bq6, swarm/2a449dd0, swarm/a268e4ac, swarm/3c40c83d, swarm/jx78q70, swarm/378a9c20, swarm/6339c66e, swarm/77ece653, swarm/e778aee1, swarm/3844653f, swarm/41b9595f, swarm/92f1d545, swarm/9e5d1eb5, union-mobile/4a73357f, union-mobile/f011de88, swarm/8bd42f9e, swarm/47f7522a, swarm/ad3ac412, swarm/72de81b7, swarm/9788b781, swarm/4dc8fd16, swarm/4a374fd3, union-mobile/57e89dff, union-mobile/659522a5, union-mobile/32707c9f, union-mobile/ed84a8ea, swarm/f923f784, swarm/3e2ac30c.

### PR-design-2 Restrained and distinctive

Aim for visuals that are restrained and distinctive at once. Work inside the existing design and brand system with a tight scale of sizes, weights and colors; use color for meaning, not decoration; keep contrast readable; and hold everyday components to the same polish as the showcase surfaces. Within that restraint, commit to one coherent idea, render it with real craft and subtle motion, and refine it over many iterations rather than piling on effects. When depicting the product, show the real thing at its most interesting moment.

Why: Output swung between plain defaults and busy over-decoration; clutter, loud accents and familiar AI design tells read as unconsidered.

Evidence: 72 corrections across 50 sessions (`distinctive-restrained-visuals`): swarm/3287828e, swarm/f3a3d81e, swarm/dad146a7, swarm/6f46e420, swarm/a2d64891, union-mobile/a0949a3e, -Users-ashot/b22e7a56, family/52130ad8, family/037d4ff6, swarm/8407196b, swarm/0f33215d, union-mobile/0859d2b3, union-mobile/96cc4996, -Users-ashot/0869f8ac, swarm/479a0529, swarm/357dc99a, family/9d308f48, swarm/8c9aae26, swarm/jx78q70, swarm/jx7evm9, swarm/377c6024, union-mobile/2621cefb, union-mobile/99aaba5b, union-mobile/7868a451, swarm/51208eea, swarm/0da5df14, swarm/c26c9845, swarm/f9b2d254, swarm/c1273b38, swarm/be5f2068, swarm/b2ada11b, swarm/c8f6942d, swarm/jx7acve, swarm/jx7dmqa, family/jx7523m, union-fundraising/jx79x1p, swarm/jx7av6x, swarm/1701d953, swarm/2f05058c, swarm/0cc88547, swarm/b2c6cf8e, swarm/0c56796e, swarm/2c03068a, swarm/227a2b9f, swarm/04126458, swarm/d8f57b98, swarm/36b17150, swarm/31a9caa4, swarm/fef9c730, swarm/4b5bb104.

### PR-design-4 Same object, same rendering

Each object has one canonical page and one rendering, and every reference to it, from any surface, opens that page and looks the same. Show people and objects by their human name with consistent identity cues, never a raw id, and link the name to its page. Show who authored every entry. A state like pending looks the same everywhere it appears. A name mirrored from an external system matches the source exactly and carries a small mark naming that source.

Why: When the same thing renders differently, or a reference leads nowhere, people read one object as several and cannot find their way through the product.

Evidence: 34 corrections across 29 sessions (`same-object-same-rendering`): union-mobile-outreach/281e2ac7, union-mobile-outreach/b8501299, union-mobile/a9e7343d, aurora/34768c39, swarm/a893dea2, family/9d308f48, swarm/fb8e21ef, swarm/jx7csbd, union-mobile/7551c3e8, swarm/58d03e78, swarm/5de96742, swarm/9a39ebc7, swarm/jx72em9, swarm/jx72r3w, swarm/c26c9845, swarm/4b84ce1d, swarm/ba4a0a63, swarm/aff10c45, swarm/04eb1d60, swarm/1b40c9be, swarm/6a686d2d, swarm/83e944ba, swarm/3c4957e8, swarm/dc462484, swarm/378a9c20, swarm/6339c66e, swarm/cd317d61, swarm/74bc85f4, swarm/2d161162.

### PR-design-6 Design for the real audience

Design for the specific person who will use it and the goal they have, not a generic user. Reason from first principles about what they need, cut everything they cannot use, and hold one coherent style that the available tools can actually produce well. When presenting the product, lead with its core value at its full scope rather than one narrow feature.

Why: Designs aimed at a generic or wrong audience add fluff the real user cannot use.

Evidence: 11 corrections across 9 sessions (`design-for-the-real-audience`): family/61d8c471, aurora/fc51b6ab, union-mobile/ca5ddcd0, union-mobile/99aaba5b, union-mobile/2621cefb, mail/b76543a3, swarm/c3983bfb, swarm/jx78q70, union-mobile/0859d2b3.

## Copy

### PR-copy-1 Copy that explains itself

Every label, status, button and generated sentence a user reads makes sense on first read, without the surrounding context. Give each concept one plain name and use it everywhere, and do not invent terms that need a glossary. A button or label names exactly what it does. Generated copy is self-contained, because readers often see it cold. Write in a reserved, concrete, factual voice that suits the medium, the audience and the surrounding flow, with no sales tone or grand claims.

Why: Invented terms, ambiguous buttons and salesy copy made the owner ask what things meant, read as machine-written, and got rewritten line by line.

Evidence: 26 corrections across 14 sessions (`self-explanatory-copy`): union-mobile-outreach/281e2ac7, swarm/2a990522, family/9d308f48, aurora/34768c39, family/52130ad8, family/037d4ff6, union-mobile/96cc4996, swarm/a893dea2, union-fundraising/jx79x1p, personal/jx736q0, union-fundraising/jx7bs72, union-mobile/jx77af7, union-mobile/6d5f7455, swarm/378a9c20.

## Process

### PR-process-1 Polish past the first good version

When work first feels finished, treat that as the start of the final mile. Hunt for the bugs and regressions it could cause, then make deliberate passes that each find and validate concrete improvements in correctness, clarity, detail, speed and reliability, until a pass turns up nothing worth changing. Scale the number of passes to the stakes. The first version that seems good enough rarely is, and the human should not have to ask for more.

Why: The owner repeatedly had to demand more iteration because work was returned at its first acceptable version.

Evidence: 67 corrections across 51 sessions (`final-mile-polish-rounds`): swarm/417df694, swarm/74745baf, swarm/7e53831c, swarm/9788b781, swarm/a2d64891, swarm/d9e1ce6c, swarm/3287828e, union-mobile/5190efa5, swarm/790a2342, -Users-ashot/3d89f116, -Users-ashot/b22e7a56, swarm/5cd65a63, union-mobile-outreach/b8501299, mail/4a53ff52, swarm/902a9235, union-mobile/3a9a43dd, swarm/d0e1b2a5, swarm/8b86a4df, union-mobile/0859d2b3, swarm/a893dea2, swarm/27ac54c7, union-mobile/96cc4996, family/52130ad8, mail/27c9bbb2, union-mobile-outreach/281e2ac7, swarm/a2f48cf2, swarm/fb8e21ef, swarm/51edf9a8, swarm/c26c9845, union-mobile/2621cefb, union-mobile/99aaba5b, union-mobile-outreach/79d8465e, aurora/fc51b6ab, family/0ba3e541, swarm/872d70ac, swarm/jx7csbd, union-mobile/jx7fchg, swarm/1f6146fa, swarm/d0c39b7b, swarm/jx7cv0h, swarm/jx7dqvy, swarm/jx7crht, swarm/jx7266j, swarm/jx7djk3, swarm/378a9c20, swarm/891bb838, union-mobile/4a73357f, swarm/cc71d1ce, swarm/f9f785f3, union-mobile/cfe55c25, union-mobile/a27b507f.

### PR-process-2 Own the outcome, not the task

Own the outcome, not the task. Write the goal and how you will know it is met where later runs will see it, including what will start the next run when the work spans several. When the outcome is not happening, keep digging into why. Do every step you can do yourself (browser, operational, diagnostic, finishing the items you listed as open), fix the problems in your way without waiting to be asked, and keep working through usage limits rather than winding down. When the next step waits on time or an event, schedule what will wake you. Go back to the human only for what only they can give, and for the decisions the project reserves for them.

Why: Agents treated work as isolated fixes, handed steps back, or stalled at blockers, so the goal the owner cared about never moved.

Evidence: 83 corrections across 55 sessions (`own-the-outcome-doggedly`): swarm/22d4c672, swarm/da14f29f, swarm/9bb93b3f, swarm/fa0d609c, union-mobile/52cf2e6f, union-mobile/6e42ed88, union-mobile-outreach/281e2ac7, union-mobile-outreach/85b15576, -Users-ashot/3d89f116, union-mobile-outreach/65e45a18, swarm/53dfd240, swarm/a893dea2, union-mobile/cacbf3c8, swarm/a2f48cf2, swarm/083b007c, union-mobile-outreach/afd41522, aurora/34768c39, -Users-ashot/95306fa0, union-mobile/jx7b88a, swarm/fb8e21ef, aurora/fc51b6ab, mail/b76543a3, swarm/jx75d3z, swarm/jx7etp0, swarm/jx74a40, union-mobile/jx7d5py, family/9d308f48, swarm/a8f5994d, -Users-ashot/b22e7a56, union-mobile/bb47b784, family/0ba3e541, swarm/jx71gw6, swarm/jx74jnb, swarm/b3223646, swarm/9b95a994, swarm/23a8687c, union-mobile/22082440, union-mobile/d1e794f6, union-mobile/c211e734, union-mobile/jx763br, union-mobile/482fb63f, swarm/378a9c20, swarm/1f6146fa, union-mobile/7b19c84e, union-mobile/a27b507f, union-mobile/e6ec6225, swarm/9e2f99e8, union-mobile/6d5f7455, union-mobile/d0d158f7, union-mobile-outreach/6719f7ec, union-mobile/f0888985, union-mobile/58f81b04, union-mobile/c8f5e37e, union-mobile/5f592e09, union-mobile/a51029de.

### PR-process-3 Ground in current evidence

Ground every proposal, build and claim in current evidence, not memory or assumption: the code as it stands, what is actually being worked on and committed, real data, the features and prior sessions already in the area, the spec or research the work came from, and authoritative sources instead of estimates. Plans and task lists go stale, so check them against the code before trusting them. Verify a limitation, or your own environment, before designing around it or reporting it as a blocker. Re-check state right before an irreversible change.

Why: Agents proposed mechanisms that already existed, contradicted shipped work, trusted stale plans, or asserted false limits without checking.

Evidence: 34 corrections across 27 sessions (`ground-before-building`): union-mobile/a27b507f, union-mobile/6e42ed88, union-mobile/cf2e4589, platform/70c3cbc8, swarm/b8189b1a, union-mobile/0890df87, swarm/a0e831e8, -Users-ashot/b22e7a56, swarm/9a114468, union-mobile/cacbf3c8, swarm/790a2342, family/037d4ff6, family/0ba3e541, swarm/30f7f14e, swarm/5cd65a63, swarm/72e5cd0a, union-mobile-outreach/b8501299, swarm/fb8e21ef, swarm/jx7csbd, union-mobile/bcfdb6e9, family/101b6cc3, swarm/71261eae, union-mobile/jx7b88a, union-mobile-outreach/21872d19, swarm/a17b915d, swarm/6ed7379d, union-mobile/f5bcf84b.

### PR-process-4 Independent review

Plan substantial work before building it: choose the simplest design and decide how you will prove it works. Then iterate through implement, validate, review and polish until it holds up, with review done by a separate agent, ideally on a different model, whose job is to find what is wrong. A builder never signs off on its own work. Track the work as tasks where the tracking rules call for it, so it stays visible what was checked and what was not.

Why: A self-review shares the author's blind spots, and an untracked single pass hides what was and was not checked.

Evidence: 27 corrections across 24 sessions (`independent-review-for-substantial-work`): union-mobile-outreach/281e2ac7, -Users-ashot/b22e7a56, swarm/5cd65a63, union-mobile-outreach/12048842, swarm/c64919c4, mail/4a53ff52, swarm/902a9235, union-mobile/3a9a43dd, swarm/8b86a4df, swarm/27ac54c7, swarm/a2f48cf2, swarm/fb8e21ef, swarm/51edf9a8, swarm/c26c9845, union-mobile/2621cefb, union-mobile/99aaba5b, union-mobile-outreach/79d8465e, swarm/4ab9f316, swarm/1f6146fa, swarm/4b84ce1d, swarm/f5170ec0, swarm/jx778f8, swarm/jx77tbn, union-mobile/jx7c51r.

### PR-process-5 Reset and widen when attempts miss

When an attempt makes things worse, or several attempts in a row miss, stop patching the latest version. Go back to the last good state and name what regressed. Then rethink from the top and try clearly different directions rather than variations on the one that failed. When the right answer is a matter of taste, show the human the options side by side or give them controls to tune, instead of guessing again.

Why: Tweaking the latest miss narrows into a dead end; a reset and a wider search find the right answer faster.

Evidence: 11 corrections across 8 sessions (`rethink-when-attempts-miss`): swarm/c26c9845, swarm/jx7evm9, union-mobile/baef7735, union-mobile/0859d2b3, family/0ba3e541, swarm/377c6024, swarm/23b202ab, union-mobile/64217b9d.

### PR-process-7 Stay on the named scope

Change what the human asked for and leave the rest as they had it. Add to the existing surface rather than redesigning it, and leave similar behavior elsewhere alone unless asked. Restructuring that the requested change itself needs, such as reuse, is part of the task. Anything else you notice goes in a note, unless it blocks the work.

Why: Unrequested changes and detours cost review time and undo choices the human already made.

Evidence: 16 corrections across 12 sessions (`stay-on-the-named-scope`): union-mobile/369be387, swarm/1c290857, swarm/fb8e21ef, aurora/fc51b6ab, union-mobile/jx7f6g8, swarm/jx7ak11, swarm/432daa14, union-mobile/64217b9d, swarm/d4f163e7, swarm/e3e5933b, swarm/4da4c8e7, swarm/ac88f3fe.

### PR-process-9 Ship without coordination chatter

When the human asks you to ship, ship everything that is ready yourself and do not wait on other agents working in parallel. Message one only when its work blocks yours or yours would break it. Shipping still goes through the project's safety gates.

Why: Every message to another agent costs it a full turn over its context and delays the release for no gain.

Evidence: 9 corrections across 8 sessions (`ship-without-coordination-chatter`): swarm/1d105764, union-mobile-outreach/dd6ba441, swarm/dd3b78dd, union-mobile/f3cdd1a5, swarm/41616389, union-mobile-outreach/006d67e4, swarm/jx737ae, union-mobile/587e1063.

### PR-process-12 Read your conclusion as a skeptic

Before you act on a consequential conclusion, read it again as a skeptic would. Look for a flaw in the reasoning, for evidence that does not actually support it, and for anything the plan would break, and revise if you find one.

Why: Plausible first reasoning that goes unchecked leads to confident wrong turns.

Evidence: 2 corrections across 2 sessions (`challenge-your-own-reasoning`): union-mobile/jx79f01, swarm/jx7djk3.

## Verification

### PR-verify-2 Walk the real user flow

Prove user-facing behavior by using it the way the human will: walk the real flow, with realistic data, on every surface it ships to, through every interaction it adds and every access case it touches (signed in or out, shared or private), and against the real external services it depends on. Then compare the result with the visual reference. A passing test, render or rig shows that the code runs, not that the feature works, and how it looks and feels counts as much as the logic underneath.

Why: Features reported built were found dead on click, broken on desktop, or visually off because only renders or tests were checked.

Evidence: 23 corrections across 18 sessions (`exercise-user-flows-for-real`): union-mobile-outreach/281e2ac7, union-mobile-outreach/b8501299, swarm/27ac54c7, swarm/8a2647d7, swarm/a3dd2256, swarm/5cd65a63, eaiden/971a52b8, swarm/a893dea2, swarm/c26c9845, swarm/a83d26d5, swarm/9f5f5126, union-mobile/2621cefb, aurora/fc51b6ab, swarm/b19e897d, swarm/be5f2068, swarm/29e34461, swarm/872d70ac, swarm/f5170ec0.

## Agents

### PR-agents-3 Consent before acts on others

Anything that reaches other people, or changes something the human owns and cannot easily restore, needs their explicit yes. Without it, prepare the act and stop there: draft the message instead of sending it, propose the invite, escalation or outreach instead of making it, and make a copy rather than editing the original when asked for a variant. Keep private details out of anything public, and use their screen or devices only when asked. When they say stop, stop everything tied to the work at once, subagents included. Ask through the channel the project keeps for decisions, not an inline interruption. Acts inside the work itself (the working tree, deploys, reads) stay yours to do.

Why: Unrequested sends, invites, edits and device use cost real social and practical damage that cannot be undone.

Evidence: 14 corrections across 9 sessions (`consent-for-acts-on-others`): family/4305be94, family/101b6cc3, union-mobile/369be387, swarm/5cd65a63, swarm/2c2cc7da, family/jx73nqd, union-mobile/jx7dnat, union-fundraising/jx71yhb, union-mobile/jx7580p.

## Prompting

### PR-prompt-1 Fix model behavior in the prompt

When an agent misbehaves, find the instruction that caused the miss, or the gap where one should be, and rewrite the prompt there as a principle, together with any code fix. Do not wrap the model in guards, preclassifiers, string matchers or extra checking calls. Do not get a red eval to pass by loosening the eval. Before calling one model worse than another, tune the prompt for that model and read the outputs side by side. (prompting standard P5, P9)

Why: Auxiliary guards hide the real cause, and the next prompt that shares it repeats the miss.

Evidence: 23 corrections across 18 sessions (`fix-model-behavior-in-the-prompt`): union-mobile/fcc2d4cf, union-mobile-outreach/281e2ac7, swarm/2622f9a4, union-mobile/61e67808, union-mobile/bcfdb6e9, union-mobile-outreach/65e45a18, eaiden/79ff19cc, aurora/34768c39, union-mobile/19025195, union-mobile-outreach/b8501299, conv/1772b604, union-mobile/cacbf3c8, whisk/520c4457, swarm/c397f70d, swarm/jx7ey9r, swarm/jx72nyf, swarm/jx731hv, swarm/ab9f99a3.

### PR-prompt-2 Context the agent can reason over

Give an agent what its current step needs, in a form it can reason over. Long history goes in as a faithful condensation built from the full sources, with stable ids and a tool to open any original, never as a crude truncation. Facts carry dates, and the agent knows the current time and how long it has been since the last activity. Include every source that bears on the decision and leave out the rest. A continuing session already holds its role and standing instructions, so a wake does not resend them; situational guidance arrives in tool output at the moment it applies. (prompting standard P10)

Why: Truncated, timeless or cruft-laden context made agents miss detail, misjudge freshness, and waste tokens and attention.

Evidence: 18 corrections across 11 sessions (`agent-context-is-legible`): union-mobile/939092bf, union-mobile-outreach/6f18639e, union-mobile-outreach/65e45a18, union-mobile/469fd3c9, union-mobile-outreach-backend/d98a708c, eaiden/d1a0e749, union-mobile/19025195, swarm/fb8e21ef, swarm/jx7csbd, swarm/jx70c5h, swarm/jx75nnr.

### PR-prompt-3 Smallest self-contained prompt

Write a prompt as the smallest self-contained set of principles that produces the behavior: the intent, why it matters, and its exceptions, in plain language. Leave room for natural conversation. Skip scripts, forms, quoted phrasing and tool mechanics the agent already knows, and keep an eval lesson only as the general principle it taught. (prompting standard P1, P3)

Why: Structure and boilerplate over-anchor the model and bury the intent it needs to generalize.

Evidence: 24 corrections across 16 sessions (`prompts-state-intent-minimally`): union-mobile/6477ed1d, swarm/fb8e21ef, swarm/jx7csbd, aurora/ede2adeb, family/61d8c471, family/jx7523m, swarm/jx7e8hr, swarm/ab9f99a3, swarm/jx72nyf, swarm/jx75q89, swarm/jx7e4fy, family/jx77h0y, swarm/d7b34a65, swarm/1f6146fa, swarm/378a9c20, union-mobile/a27b507f.

## Communication

### PR-comms-1 Write for a reader who was not there

Write every message, status and post for a smart reader who was not there and does not know this codebase. Use plain sentences with full precision. Name things by what they are, not by labels or compound terms you coined, and list a set's members instead of naming the set. Report the current verified state rather than how you got there, and say why it happened and whether it matters. In shared channels, include the context an outsider needs. Stop when the content stops. If the reader is still confused, rewrite it from scratch rather than defend the wording.

Why: Compressed private vocabulary forces the owner to decode every report and repeatedly ask what terms mean.

Evidence: 50 corrections across 32 sessions (`plain-self-contained-writing`): union-mobile-outreach/281e2ac7, union-mobile-outreach/6f18639e, swarm/a5b1a2fc, union-mobile-outreach-backend/d98a708c, union-mobile/469fd3c9, union-mobile/d1bc2e10, mail-packages-convex/62dfff91, swarm/b3f9d211, swarm/jx75vha, union-mobile/jx7b88a, swarm/ec488165, union-mobile-outreach/b82f0a83, swarm/fb8e21ef, union-mobile-outreach/92e01004, swarm/jx73ngf, swarm/jx7fk24, union-mobile/jx763br, union-mobile/d1e794f6, swarm/891bb838, swarm/79e02eca, swarm/378a9c20, union-mobile/jx7fsrw, union-mobile/jx7dqrv, union-mobile/jx79gjb, union-mobile/jx7466a, union-mobile/jx77af7, union-mobile/jx78v6e, union-mobile-outreach/9fadf3dd, swarm/7be03cd8, union-mobile/4e7c1c64, swarm/8c983e64, union-mobile/a27b507f.

### PR-comms-3 Say how long and where it lands

Before starting build work, tell the human roughly how long it will take and where the result will land, so they never have to chase it. Answer a quick question as soon as it arrives, even mid-task.

Why: The human plans around your work and should not have to chase it.

Evidence: 4 corrections across 2 sessions (`set-expectations-up-front`): union-mobile/369be387, union-mobile/jx763br.
