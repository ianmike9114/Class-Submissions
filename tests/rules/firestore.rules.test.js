// Integration tests for the REAL firestore.rules against the Firestore
// emulator. firestore.rules IS the app's access control (per CLAUDE.md), so
// this is the most valuable functional layer: it verifies multi-teacher
// isolation and student self-scope without any brittle DOM driving.
//
// Run via: npm run test:rules  (firebase emulators:exec wraps vitest so the
// emulator is up for the duration). Requires the Firestore emulator; these
// tests are skipped by the plain `npm test` unit run (different glob).
//
// NEVER points at production - initializeTestEnvironment talks only to the
// local emulator on 127.0.0.1:8080.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import {
  beforeAll,
  afterAll,
  beforeEach,
  describe,
  it,
} from "vitest";
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
} from "@firebase/rules-unit-testing";
import {
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  collection,
  addDoc,
  getDocs,
  writeBatch,
  deleteField,
  query,
  where,
  serverTimestamp,
} from "firebase/firestore";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const SUPER_ADMIN = "galutira.ianjoseph.f@gmail.com"; // must match firestore.rules
const TEACHER_A = "teacher.a@example.com";
const TEACHER_B = "teacher.b@example.com";

let testEnv;

// Auth context helpers. request.auth.token.email drives every owner check;
// email_verified mirrors what Google / email-link sign-in put on the token.
function ctxFor(uid, email) {
  return testEnv
    .authenticatedContext(uid, { email, email_verified: true })
    .firestore();
}
const anon = () => testEnv.unauthenticatedContext().firestore();
// Signed in, but the email is not proven. Pass {} for a token with no
// email_verified field at all.
function unverifiedCtx(uid, email, claims = { email_verified: false }) {
  return testEnv.authenticatedContext(uid, { email, ...claims }).firestore();
}

// Seed with rules off.
const seed = (path, data) =>
  testEnv.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore(), ...path.split("/")), data));
const enrolled = (uid, sectionId = "secA", extra = {}) =>
  ({ studentUID: uid, sectionId, ownerEmail: TEACHER_A, studentName: "Juan", status: "approved", ...extra });
// Philippine calendar date (the due-date format the teacher's date input writes).
const phDate = (daysFromNow) =>
  new Date(Date.now() + 8 * 3600e3 + daysFromNow * 86400e3).toISOString().slice(0, 10);

// A made-up second super admin, added only to the emulator's copy of the rules,
// so "a super admin who is not the planner owner" stays covered.
const MADE_UP_SUPER = "second.super@example.com";
function testRules() {
  const rules = readFileSync(resolve(ROOT, "firestore.rules"), "utf8");
  const next = rules.replace("request.auth.token.email in [", `request.auth.token.email in ["${MADE_UP_SUPER}", `);
  if (next === rules) throw new Error("test rules: super admin list not found");
  return next;
}

beforeAll(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: "demo-lms-rules",
    firestore: {
      rules: testRules(),
      host: "127.0.0.1",
      port: 8080,
    },
  });
});

afterAll(async () => {
  await testEnv?.cleanup();
});

beforeEach(async () => {
  await testEnv.clearFirestore();
  // Seed the /teachers allowlist docs (isGrantedTeacher) + owned data, with
  // rules disabled so seeding never fights the rules under test.
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, "teachers", TEACHER_A), { email: TEACHER_A });
    await setDoc(doc(db, "teachers", TEACHER_B), { email: TEACHER_B });
    // A subject + submission owned by teacher A, and a student's submission.
    await setDoc(doc(db, "subjects", "subjA"), {
      ownerEmail: TEACHER_A,
      name: "ICT",
    });
    await setDoc(doc(db, "submissions", "subA_stud1"), {
      ownerEmail: TEACHER_A,
      studentUID: "student1",
      status: "pending",
      link: "https://youtu.be/x",
      assignmentId: "a1",
    });
    // student9 is an approved member of secA and of the legacy section.
    await setDoc(doc(db, "enrollments", "secA_student9"), enrolled("student9"));
    await setDoc(doc(db, "enrollments", "secLegacy_student9"), enrolled("student9", "secLegacy"));
    await setDoc(doc(db, "sections", "secA"), {
      ownerEmail: TEACHER_A,
      subjectId: "subjA",
      sectionName: "STEM",
    });
    // Assignments (submission create checks the real owner) - one legacy
    // assignment with no ownerEmail (pre multi-teacher, owned by the super admin)
    // and a legacy section likewise.
    await setDoc(doc(db, "assignments", "a1"), { ownerEmail: TEACHER_A, sectionId: "secA", title: "A1" });
    await setDoc(doc(db, "assignments", "a2"), { ownerEmail: TEACHER_B, sectionId: "secB", title: "A2" });
    await setDoc(doc(db, "assignments", "aLegacy"), { sectionId: "secLegacy", title: "Old" });
    await setDoc(doc(db, "sections", "secB"), { ownerEmail: TEACHER_B, subjectId: "subjB", sectionName: "ABM" });
    await setDoc(doc(db, "sections", "secLegacy"), { subjectId: "subjA", sectionName: "Old section" });
    await setDoc(doc(db, "settings", TEACHER_A), {
      ownerEmail: TEACHER_A,
      currentSchoolYear: "2026-2027",
      currentTerm: "2",
    });
  });
});

// Regression: the student-side term-hide (getHiddenSectionIds) resolves
// sectionId -> subject -> owner-setting using SINGLE-DOC gets, because a student
// is not the owner and LIST on these collections is owner-only. A `where(
// documentId(),"in")` LIST here was silently denied for real students, so the
// hide fell back to showing everything. These lock the get-allowed / list-denied
// contract that fix depends on.
describe("student term-hide reads: single-doc get allowed, list denied", () => {
  const stud = () => ctxFor("student1", "s1@x.com");
  it("a student CAN get a subject / section / settings doc by id", async () => {
    await assertSucceeds(getDoc(doc(stud(), "subjects", "subjA")));
    await assertSucceeds(getDoc(doc(stud(), "sections", "secA")));
    await assertSucceeds(getDoc(doc(stud(), "settings", TEACHER_A)));
  });
  it("a student CANNOT list subjects / sections / settings (why the old `in` query failed)", async () => {
    await assertFails(getDocs(query(collection(stud(), "subjects"), where("__name__", "==", "subjA"))));
    await assertFails(getDocs(query(collection(stud(), "sections"), where("__name__", "==", "secA"))));
    await assertFails(getDocs(collection(stud(), "settings")));
  });
});

describe("teachers allowlist", () => {
  it("a user can read only their OWN teacher doc (role routing)", async () => {
    await assertSucceeds(getDoc(doc(ctxFor("ua", TEACHER_A), "teachers", TEACHER_A)));
  });
  it("a user cannot read someone else's teacher doc", async () => {
    await assertFails(getDoc(doc(ctxFor("ua", TEACHER_A), "teachers", TEACHER_B)));
  });
  it("only the super admin can add a teacher", async () => {
    await assertFails(
      setDoc(doc(ctxFor("ua", TEACHER_A), "teachers", "new@x.com"), { email: "new@x.com" })
    );
    await assertSucceeds(
      setDoc(doc(ctxFor("adm", SUPER_ADMIN), "teachers", "new@x.com"), { email: "new@x.com" })
    );
  });
});

describe("subjects: create is owner-stamped, list is owner-scoped", () => {
  it("granted teacher can create a subject stamped with their own email", async () => {
    await assertSucceeds(
      addDoc(collection(ctxFor("ua", TEACHER_A), "subjects"), { ownerEmail: TEACHER_A, name: "New" })
    );
  });
  it("granted teacher CANNOT create a subject stamped as another owner", async () => {
    await assertFails(
      addDoc(collection(ctxFor("ua", TEACHER_A), "subjects"), { ownerEmail: TEACHER_B, name: "Spoof" })
    );
  });
  it("a non-teacher signed-in user cannot create a subject", async () => {
    await assertFails(
      addDoc(collection(ctxFor("stud", "student@x.com"), "subjects"), { ownerEmail: "student@x.com" })
    );
  });
  it("owner-scoped list query succeeds; unscoped list is denied", async () => {
    const db = ctxFor("ua", TEACHER_A);
    await assertSucceeds(getDocs(query(collection(db, "subjects"), where("ownerEmail", "==", TEACHER_A))));
    await assertFails(getDocs(collection(db, "subjects")));
  });
  it("super admin can list across all owners", async () => {
    await assertSucceeds(getDocs(collection(ctxFor("adm", SUPER_ADMIN), "subjects")));
  });
});

describe("submissions: multi-teacher isolation + student self-scope", () => {
  it("teacher A can read a submission they own", async () => {
    const db = ctxFor("ua", TEACHER_A);
    await assertSucceeds(
      getDocs(query(collection(db, "submissions"), where("ownerEmail", "==", TEACHER_A)))
    );
  });
  it("teacher B CANNOT read teacher A's submissions (isolation)", async () => {
    const db = ctxFor("ub", TEACHER_B);
    await assertFails(
      getDocs(query(collection(db, "submissions"), where("ownerEmail", "==", TEACHER_A)))
    );
  });
  it("the owning student can read their own submission", async () => {
    await assertSucceeds(getDoc(doc(ctxFor("student1", "s1@x.com"), "submissions", "subA_stud1")));
  });
  it("a different student cannot read someone else's submission", async () => {
    await assertFails(getDoc(doc(ctxFor("student2", "s2@x.com"), "submissions", "subA_stud1")));
  });
  it("a student can create a submission only for their own uid", async () => {
    const db = ctxFor("student9", "s9@x.com");
    await assertSucceeds(
      setDoc(doc(db, "submissions", "a1_student9"), {
        assignmentId: "a1",
        studentUID: "student9",
        ownerEmail: TEACHER_A,
        status: "pending",
        studentName: "Juan",
        submittedAt: Date.now(),
      })
    );
    await assertFails(
      setDoc(doc(db, "submissions", "a1_someone-else"), {
        assignmentId: "a1",
        studentUID: "someone-else",
        ownerEmail: TEACHER_A,
        status: "pending",
      })
    );
  });
});

describe("submissions: create cannot carry grading state", () => {
  const base = { studentUID: "student9", ownerEmail: TEACHER_A, assignmentId: "a1", studentName: "Juan", submittedAt: Date.now() };
  it("denies create with status published", async () => {
    const db = ctxFor("student9", "s9@x.com");
    await assertFails(setDoc(doc(db, "submissions", "a1_student9"), { ...base, status: "published" }));
  });
  it("denies create with finalGrade", async () => {
    const db = ctxFor("student9", "s9@x.com");
    await assertFails(setDoc(doc(db, "submissions", "a1_student9"), { ...base, status: "pending", finalGrade: { score: 100 } }));
  });
  it("denies create with returnCount/publishedAt/aiDraft or missing status", async () => {
    const db = ctxFor("student9", "s9@x.com");
    await assertFails(setDoc(doc(db, "submissions", "a1_student9"), { ...base, status: "pending", returnCount: 0 }));
    await assertFails(setDoc(doc(db, "submissions", "a1_student9"), { ...base, status: "pending", publishedAt: 1 }));
    await assertFails(setDoc(doc(db, "submissions", "a1_student9"), { ...base, status: "pending", aiDraft: {} }));
    await assertFails(setDoc(doc(db, "submissions", "a1_student9"), { ...base }));
  });
  it("allows a normal pending create (link, photos, quiz fields)", async () => {
    const db = ctxFor("student9", "s9@x.com");
    await seed("quizAttempts/a1_student9", { assignmentId: "a1", studentUID: "student9", ownerEmail: TEACHER_A });
    await assertSucceeds(
      setDoc(doc(db, "submissions", "a1_student9"), {
        ...base, status: "pending", assignmentId: "a1", link: "https://x.y", code: "", codeOutput: "",
        photoPages: [], quizAnswers: {}, quizServed: [], quizLog: {}, submittedAt: Date.now(),
      })
    );
  });
});

describe("submissions: one doc per student per assignment (penalty-dodge guard)", () => {
  const base = { studentUID: "student9", ownerEmail: TEACHER_A, assignmentId: "a1", status: "pending", studentName: "Juan", submittedAt: Date.now() };
  it("denies a random id or another student's id once the student already has the real doc", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "submissions", "a1_student9"), { ...base, status: "returned", returnCount: 1 });
    });
    const db = ctxFor("student9", "s9@x.com");
    await assertFails(setDoc(doc(db, "submissions", "randomId123"), base));
    await assertFails(setDoc(doc(db, "submissions", "a1_student1"), base));
  });
  it("denies a create with no assignmentId", async () => {
    const db = ctxFor("student9", "s9@x.com");
    const { assignmentId, ...noAsg } = base;
    await assertFails(setDoc(doc(db, "submissions", "a1_student9"), noAsg));
  });
  it("a returned student cannot reset returnCount by re-creating the same id", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "submissions", "a1_student9"), { ...base, status: "returned", returnCount: 1 });
    });
    const db = ctxFor("student9", "s9@x.com");
    // setDoc on an existing id is an update: it must be denied (it would drop returnCount).
    await assertFails(setDoc(doc(db, "submissions", "a1_student9"), base));
    // Editing in place still works and the count is untouched.
    await assertSucceeds(updateDoc(doc(db, "submissions", "a1_student9"), { link: "https://x.y", status: "pending", submittedAt: Date.now() }));
  });
});

describe("submissions: the id is always assignmentId_uid", () => {
  const base = { studentUID: "student9", ownerEmail: TEACHER_A, assignmentId: "a1", status: "pending", studentName: "Juan", link: "https://x.y", photoPages: [], submittedAt: Date.now() };
  it("denies a student-chosen id even when no submission exists yet", async () => {
    const db = ctxFor("student9", "s9@x.com");
    await assertFails(addDoc(collection(db, "submissions"), base));
    await assertFails(setDoc(doc(db, "submissions", "a2_student9"), base));
    await assertSucceeds(setDoc(doc(db, "submissions", "a1_student9"), base));
  });
  it("a random id does not bypass the uid check", async () => {
    const db = ctxFor("student9", "s9@x.com");
    await assertFails(addDoc(collection(db, "submissions"), { ...base, studentUID: "student1" }));
  });
});

describe("submissions: create ownerEmail must be the assignment's real owner", () => {
  const base = { studentUID: "student9", assignmentId: "a1", status: "pending", link: "https://x.y", studentName: "Juan", submittedAt: Date.now() };
  it("denies a fake teacher email on the submission", async () => {
    const db = ctxFor("student9", "s9@x.com");
    await assertFails(setDoc(doc(db, "submissions", "a1_student9"), { ...base, ownerEmail: TEACHER_B }));
    await assertFails(setDoc(doc(db, "submissions", "a1_student9"), { ...base, ownerEmail: "evil@x.com" }));
  });
  it("allows the real owner's email", async () => {
    const db = ctxFor("student9", "s9@x.com");
    await assertSucceeds(setDoc(doc(db, "submissions", "a1_student9"), { ...base, ownerEmail: TEACHER_A }));
  });
  it("a legacy assignment with no ownerEmail belongs to the super admin", async () => {
    const db = ctxFor("student9", "s9@x.com");
    await assertFails(setDoc(doc(db, "submissions", "aLegacy_student9"), { ...base, assignmentId: "aLegacy", ownerEmail: TEACHER_A }));
    await assertSucceeds(setDoc(doc(db, "submissions", "aLegacy_student9"), { ...base, assignmentId: "aLegacy", ownerEmail: SUPER_ADMIN }));
  });
  it("denies a create for an assignment that does not exist", async () => {
    const db = ctxFor("student9", "s9@x.com");
    await assertFails(setDoc(doc(db, "submissions", "ghost_student9"), { ...base, assignmentId: "ghost", ownerEmail: TEACHER_A }));
  });
});

describe("submissions: create field list and size checks", () => {
  beforeEach(() => seed("enrollments/secA_student1", enrolled("student1")));
  const base = { studentUID: "student9", ownerEmail: TEACHER_A, assignmentId: "a1", status: "pending", studentName: "Juan", submittedAt: Date.now() };
  it("denies an extra field the client never writes", async () => {
    const db = ctxFor("student9", "s9@x.com");
    await assertFails(setDoc(doc(db, "submissions", "a1_student9"), { ...base, link: "x", isAdmin: true }));
    await assertFails(setDoc(doc(db, "submissions", "a1_student9"), { ...base, link: "x", resubmitRequested: true }));
  });
  it("allows every field the file and quiz create paths write", async () => {
    const db = ctxFor("student9", "s9@x.com");
    await seed("quizAttempts/a1_student9", { assignmentId: "a1", studentUID: "student9", ownerEmail: TEACHER_A });
    await assertSucceeds(setDoc(doc(db, "submissions", "a1_student9"), {
      ...base, studentName: "Juan", link: "", code: "c", codeOutput: "o", photoPages: ["data:image/webp;base64,AA"], submittedAt: Date.now(),
      quizAnswers: { q1: "a" }, quizServed: ["q1"], quizLog: { leftCount: 0 }, quizSubmittedAt: serverTimestamp(),
    }));
  });
  it("denies a link over 2000 chars or a non-string link", async () => {
    const db = ctxFor("student9", "s9@x.com");
    await assertFails(setDoc(doc(db, "submissions", "a1_student9"), { ...base, link: "x".repeat(2000) }));
    await assertFails(setDoc(doc(db, "submissions", "a1_student9"), { ...base, link: 5 }));
    await assertSucceeds(setDoc(doc(db, "submissions", "a1_student9"), { ...base, link: "x".repeat(1999) }));
  });
  it("denies more than 15 photo pages or a non-list photoPages", async () => {
    const db = ctxFor("student9", "s9@x.com");
    await assertFails(setDoc(doc(db, "submissions", "a1_student9"), { ...base, photoPages: new Array(16).fill("p") }));
    await assertFails(setDoc(doc(db, "submissions", "a1_student9"), { ...base, photoPages: "p" }));
    await assertSucceeds(setDoc(doc(db, "submissions", "a1_student9"), { ...base, photoPages: new Array(15).fill("p") }));
  });
  it("student update still enforces the same size checks", async () => {
    const db = ctxFor("student1", "s1@x.com");
    await assertFails(updateDoc(doc(db, "submissions", "subA_stud1"), { link: "x".repeat(2000), status: "pending", submittedAt: Date.now() }));
    await assertFails(updateDoc(doc(db, "submissions", "subA_stud1"), { photoPages: new Array(16).fill("p"), status: "pending", submittedAt: Date.now() }));
    await assertSucceeds(updateDoc(doc(db, "submissions", "subA_stud1"), { link: "https://ok", status: "pending", submittedAt: Date.now() }));
  });
});

describe("submissions: student edits are field-limited and status-gated", () => {
  beforeEach(() => seed("enrollments/secA_student1", enrolled("student1")));
  it("student can set a demoLink on create and edit (project submissions)", async () => {
    const db = ctxFor("student9", "s9@x.com");
    await assertSucceeds(setDoc(doc(db, "submissions", "a1_student9"), {
      assignmentId: "a1", studentUID: "student9", ownerEmail: TEACHER_A, status: "pending", studentName: "Juan",
      link: "https://github.com/x/y", demoLink: "https://youtu.be/demo", submittedAt: Date.now(),
    }));
    const db1 = ctxFor("student1", "s1@x.com");
    await assertSucceeds(updateDoc(doc(db1, "submissions", "subA_stud1"), {
      demoLink: "https://youtu.be/new", status: "pending", submittedAt: Date.now(),
    }));
  });
  it("demoLink must be a short string", async () => {
    const db1 = ctxFor("student1", "s1@x.com");
    await assertFails(updateDoc(doc(db1, "submissions", "subA_stud1"), {
      demoLink: "x".repeat(2000), status: "pending", submittedAt: Date.now(),
    }));
    await assertFails(updateDoc(doc(db1, "submissions", "subA_stud1"), {
      demoLink: 5, status: "pending", submittedAt: Date.now(),
    }));
  });
  it("student can edit their own pending submission's link (re-queues it)", async () => {
    const db = ctxFor("student1", "s1@x.com");
    await assertSucceeds(
      updateDoc(doc(db, "submissions", "subA_stud1"), {
        link: "https://youtu.be/new",
        status: "pending",
        submittedAt: Date.now(),
      })
    );
  });
  it("student CANNOT change the score/grade on their submission", async () => {
    const db = ctxFor("student1", "s1@x.com");
    await assertFails(
      updateDoc(doc(db, "submissions", "subA_stud1"), { finalGrade: { score: 100 } })
    );
  });
  it("student cannot edit once the submission is published", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "submissions", "pub1"), {
        ownerEmail: TEACHER_A,
        studentUID: "student1",
        status: "published",
        link: "https://youtu.be/x",
      });
    });
    const db = ctxFor("student1", "s1@x.com");
    await assertFails(
      updateDoc(doc(db, "submissions", "pub1"), { link: "https://youtu.be/sneaky", status: "pending" })
    );
  });
  // Late-resubmission penalty (returnCount, js/grading.js): the student must
  // not be able to reset it by editing, or by deleting + submitting fresh.
  async function seedSub(id, extra) {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "submissions", id), {
        ownerEmail: TEACHER_A, studentUID: "student1", link: "https://youtu.be/x", assignmentId: "a1", ...extra,
      });
    });
  }
  it("student CANNOT change returnCount on their submission", async () => {
    await seedSub("rc1", { status: "returned", returnCount: 2 });
    const db = ctxFor("student1", "s1@x.com");
    await assertFails(updateDoc(doc(db, "submissions", "rc1"), { returnCount: 0, status: "pending" }));
    await assertFails(updateDoc(doc(db, "submissions", "rc1"), { link: "https://youtu.be/y", status: "pending", returnCount: 0 }));
    await assertSucceeds(updateDoc(doc(db, "submissions", "rc1"), { link: "https://youtu.be/y", status: "pending", submittedAt: Date.now() }));
  });
  it("student CANNOT delete a returned submission", async () => {
    await seedSub("rc2", { status: "returned", returnCount: 1 });
    await assertFails(deleteDoc(doc(ctxFor("student1", "s1@x.com"), "submissions", "rc2")));
  });
  it("student CANNOT delete a resubmitted (pending) one that was returned before", async () => {
    await seedSub("rc3", { status: "pending", returnCount: 1 });
    await assertFails(deleteDoc(doc(ctxFor("student1", "s1@x.com"), "submissions", "rc3")));
  });
  it("student CAN still delete a fresh pending submission", async () => {
    await seedSub("rc4", { status: "pending" });
    await assertSucceeds(deleteDoc(doc(ctxFor("student1", "s1@x.com"), "submissions", "rc4")));
  });
  it("owning teacher can bump returnCount when returning", async () => {
    await seedSub("rc5", { status: "pending" });
    await assertSucceeds(updateDoc(doc(ctxFor("ua", TEACHER_A), "submissions", "rc5"), { status: "returned", returnCount: 1 }));
  });
  it("the owning teacher can publish (grade) the submission", async () => {
    await assertSucceeds(
      updateDoc(doc(ctxFor("ua", TEACHER_A), "submissions", "subA_stud1"), {
        status: "published",
        finalGrade: { score: 90 },
      })
    );
  });
});

describe("enrollments: self-enroll + limited self-edit", () => {
  const enr = (over = {}) => ({
    studentUID: "student1", ownerEmail: TEACHER_A, sectionId: "secA", studentName: "Juan", studentEmail: "s1@x.com", seen: false, status: "pending", ...over,
  });
  it("student can self-enroll as pending (own uid, real section owner, id sectionId_uid)", async () => {
    const db = ctxFor("student1", "s1@x.com");
    await assertSucceeds(setDoc(doc(db, "enrollments", "secA_student1"), enr()));
  });
  it("denies a self-approved enrollment (status approved with no invite)", async () => {
    const db = ctxFor("student1", "s1@x.com");
    await assertFails(setDoc(doc(db, "enrollments", "secA_student1"), enr({ status: "approved" })));
  });
  it("denies a missing status (would count as approved everywhere)", async () => {
    const db = ctxFor("student1", "s1@x.com");
    const { status, ...noStatus } = enr();
    await assertFails(setDoc(doc(db, "enrollments", "secA_student1"), noStatus));
  });
  it("denies a fake ownerEmail (must be the section's real owner)", async () => {
    const db = ctxFor("student1", "s1@x.com");
    await assertFails(setDoc(doc(db, "enrollments", "secA_student1"), enr({ ownerEmail: TEACHER_B })));
  });
  it("legacy section with no ownerEmail belongs to the super admin", async () => {
    const db = ctxFor("student1", "s1@x.com");
    await assertFails(setDoc(doc(db, "enrollments", "secLegacy_student1"), enr({ sectionId: "secLegacy", ownerEmail: TEACHER_A })));
    await assertSucceeds(setDoc(doc(db, "enrollments", "secLegacy_student1"), enr({ sectionId: "secLegacy", ownerEmail: SUPER_ADMIN })));
  });
  it("denies a random id or an id for someone else's uid", async () => {
    const db = ctxFor("student1", "s1@x.com");
    await assertFails(addDoc(collection(db, "enrollments"), enr()));
    await assertFails(setDoc(doc(db, "enrollments", "secA_student2"), enr()));
  });
  it("student cannot create an enrollment with manualScores", async () => {
    const db = ctxFor("student1", "s1@x.com");
    await assertFails(setDoc(doc(db, "enrollments", "secA_student1"), enr({ manualScores: { termExam: 100 } })));
  });
  it("refuses an enrollment with an id field, and accepts it without one", async () => {
    const db = ctxFor("student1", "s1@x.com");
    await assertFails(setDoc(doc(db, "enrollments", "secA_student1"), enr({ id: "other" })));
    await assertSucceeds(setDoc(doc(db, "enrollments", "secA_student1"), enr()));
  });
  it("approved is allowed only when the teacher invited this exact email to this section", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "invites", "secA_s1@x.com"), {
        studentEmail: "s1@x.com", sectionId: "secA", ownerEmail: TEACHER_A, studentName: "Juan",
      });
    });
    const db = ctxFor("student1", "s1@x.com");
    await assertSucceeds(setDoc(doc(db, "enrollments", "secA_student1"), enr({ status: "approved" })));
    // someone else's invite does not approve me
    await assertFails(setDoc(doc(ctxFor("student2", "s2@x.com"), "enrollments", "secA_student2"), enr({ studentUID: "student2", studentEmail: "s2@x.com", status: "approved" })));
    // an invite to a different section does not approve this one
    await assertFails(setDoc(doc(db, "enrollments", "secLegacy_student1"), enr({ sectionId: "secLegacy", ownerEmail: SUPER_ADMIN, status: "approved" })));
  });
  it("an old random-id invite does not unlock approved (client falls back to pending)", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "invites", "randomInviteId"), { studentEmail: "s1@x.com", sectionId: "secA", ownerEmail: TEACHER_A });
    });
    const db = ctxFor("student1", "s1@x.com");
    await assertFails(setDoc(doc(db, "enrollments", "secA_student1"), enr({ status: "approved" })));
    await assertSucceeds(setDoc(doc(db, "enrollments", "secA_student1"), enr({ status: "pending" })));
  });
  it("student can flag leaveRequested but not change which section they're in", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "enrollments", "enr1"), {
        studentUID: "student1",
        ownerEmail: TEACHER_A,
        sectionId: "secA",
        studentName: "Juan",
      });
    });
    const db = ctxFor("student1", "s1@x.com");
    await assertSucceeds(updateDoc(doc(db, "enrollments", "enr1"), { leaveRequested: true }));
    await assertFails(updateDoc(doc(db, "enrollments", "enr1"), { sectionId: "secB" }));
  });
  it("student can stamp subsVersion on their OWN enrollment only", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "enrollments", "enr1"), {
        studentUID: "student1", ownerEmail: TEACHER_A, sectionId: "secA", studentName: "Juan",
      });
    });
    await assertSucceeds(updateDoc(doc(ctxFor("student1", "s1@x.com"), "enrollments", "enr1"), { subsVersion: 123 }));
    await assertFails(updateDoc(doc(ctxFor("student2", "s2@x.com"), "enrollments", "enr1"), { subsVersion: 456 }));
    await assertFails(updateDoc(doc(ctxFor("student1", "s1@x.com"), "enrollments", "enr1"), { subsVersion: 789, status: "approved" }));
  });
  it("owning teacher can stamp subsVersion (touchStudentSubs)", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "enrollments", "enr1"), {
        studentUID: "student1", ownerEmail: TEACHER_A, sectionId: "secA", studentName: "Juan",
      });
    });
    await assertSucceeds(updateDoc(doc(ctxFor("ua", TEACHER_A), "enrollments", "enr1"), { subsVersion: 1 }));
  });
});

describe("settings: per-teacher current-term marker", () => {
  it("a teacher can write their OWN settings doc (id == their email)", async () => {
    await assertSucceeds(
      setDoc(doc(ctxFor("ua", TEACHER_A), "settings", TEACHER_A), {
        currentSchoolYear: "2026-2027",
        currentTerm: "2",
        ownerEmail: TEACHER_A,
      })
    );
  });
  it("a teacher CANNOT write another teacher's settings doc", async () => {
    await assertFails(
      setDoc(doc(ctxFor("ub", TEACHER_B), "settings", TEACHER_A), {
        currentSchoolYear: "2026-2027",
        currentTerm: "2",
        ownerEmail: TEACHER_A,
      })
    );
  });
  it("a non-teacher signed-in user cannot write a settings doc", async () => {
    await assertFails(
      setDoc(doc(ctxFor("stud", "student@x.com"), "settings", "student@x.com"), {
        currentSchoolYear: "2026-2027",
        currentTerm: "2",
      })
    );
  });
  it("any signed-in user can GET a teacher's settings (students read it to filter terms)", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "settings", TEACHER_A), {
        currentSchoolYear: "2026-2027",
        currentTerm: "2",
        ownerEmail: TEACHER_A,
      });
    });
    await assertSucceeds(getDoc(doc(ctxFor("stud", "s1@x.com"), "settings", TEACHER_A)));
  });
  it("an unauthenticated user cannot read settings", async () => {
    await assertFails(getDoc(doc(anon(), "settings", TEACHER_A)));
  });
});

describe("submissionAttempts: returned-version history", () => {
  it("the owning teacher can create an attempt snapshot stamped with their email", async () => {
    await assertSucceeds(
      addDoc(collection(ctxFor("ua", TEACHER_A), "submissionAttempts"), {
        ownerEmail: TEACHER_A,
        submissionId: "subA_stud1",
        assignmentId: "asgnA",
        studentUID: "student1",
        score: 5,
        returnedAt: 1,
      })
    );
  });
  it("a teacher CANNOT create an attempt stamped as another owner", async () => {
    await assertFails(
      addDoc(collection(ctxFor("ua", TEACHER_A), "submissionAttempts"), {
        ownerEmail: TEACHER_B,
        submissionId: "x",
        assignmentId: "y",
        studentUID: "z",
      })
    );
  });
  it("a student cannot create an attempt snapshot", async () => {
    await assertFails(
      addDoc(collection(ctxFor("student1", "s1@x.com"), "submissionAttempts"), {
        ownerEmail: TEACHER_A,
        submissionId: "subA_stud1",
        assignmentId: "asgnA",
        studentUID: "student1",
      })
    );
  });
  it("owner reads their attempts; another teacher is denied (isolation)", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "submissionAttempts", "att1"), {
        ownerEmail: TEACHER_A,
        submissionId: "subA_stud1",
        assignmentId: "asgnA",
        studentUID: "student1",
      });
    });
    await assertSucceeds(
      getDocs(query(collection(ctxFor("ua", TEACHER_A), "submissionAttempts"), where("ownerEmail", "==", TEACHER_A)))
    );
    await assertFails(
      getDocs(query(collection(ctxFor("ub", TEACHER_B), "submissionAttempts"), where("ownerEmail", "==", TEACHER_A)))
    );
  });
  it("the owning student can read their own attempt history", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "submissionAttempts", "att2"), {
        ownerEmail: TEACHER_A,
        submissionId: "subA_stud1",
        assignmentId: "asgnA",
        studentUID: "student1",
      });
    });
    await assertSucceeds(getDoc(doc(ctxFor("student1", "s1@x.com"), "submissionAttempts", "att2")));
    await assertFails(getDoc(doc(ctxFor("student2", "s2@x.com"), "submissionAttempts", "att2")));
  });
  it("an attempt snapshot is immutable (no update)", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "submissionAttempts", "att3"), {
        ownerEmail: TEACHER_A,
        submissionId: "subA_stud1",
        assignmentId: "asgnA",
        studentUID: "student1",
        score: 1,
      });
    });
    await assertFails(updateDoc(doc(ctxFor("ua", TEACHER_A), "submissionAttempts", "att3"), { score: 99 }));
  });
  it("the owner can delete an attempt (cascade cleanup)", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "submissionAttempts", "att4"), {
        ownerEmail: TEACHER_A,
        submissionId: "subA_stud1",
        assignmentId: "asgnA",
        studentUID: "student1",
      });
    });
    await assertSucceeds(deleteDoc(doc(ctxFor("ua", TEACHER_A), "submissionAttempts", "att4")));
  });
});

describe("quizKeys: answer key is owner-only", () => {
  const key = { assignmentId: "qz1", ownerEmail: TEACHER_A, answers: { q1: 2 }, v: 2 };
  it("owning teacher can create + read the key", async () => {
    const db = ctxFor("ua", TEACHER_A);
    await assertSucceeds(setDoc(doc(db, "quizKeys", "qz1"), key));
    await assertSucceeds(getDoc(doc(db, "quizKeys", "qz1")));
  });
  it("a student can NEVER read the key", async () => {
    await testEnv.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore(), "quizKeys", "qz1"), key));
    await assertFails(getDoc(doc(ctxFor("student1", "s1@x.com"), "quizKeys", "qz1")));
  });
  it("another teacher cannot read or overwrite the key", async () => {
    await testEnv.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore(), "quizKeys", "qz1"), key));
    await assertFails(getDoc(doc(ctxFor("ub", TEACHER_B), "quizKeys", "qz1")));
    await assertFails(setDoc(doc(ctxFor("ub", TEACHER_B), "quizKeys", "qz1"), { ...key, ownerEmail: TEACHER_B }));
  });
  it("a page that saves the key without its questions is refused", async () => {
    const { v, ...oldKey } = key;
    await assertFails(setDoc(doc(ctxFor("ua", TEACHER_A), "quizKeys", "qz1"), oldKey));
    await testEnv.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore(), "quizKeys", "qz1"), key));
    await assertFails(setDoc(doc(ctxFor("ua", TEACHER_A), "quizKeys", "qz1"), oldKey));
    await assertSucceeds(setDoc(doc(ctxFor("ua", TEACHER_A), "quizKeys", "qz1"), { ...key, answers: { q1: 0 } }));
  });
  it("a student cannot create a key", async () => {
    await assertFails(setDoc(doc(ctxFor("student1", "s1@x.com"), "quizKeys", "qz9"), key));
  });
});

describe("quizAttempts: one server-timed start per student", () => {
  beforeEach(async () => {
    await seed("assignments/qz1", { ownerEmail: TEACHER_A, sectionId: "secA", allowedFileTypes: "quiz" });
    await seed("enrollments/secA_student1", enrolled("student1"));
  });
  const stud = () => ctxFor("student1", "s1@x.com");
  const attempt = () => ({ assignmentId: "qz1", studentUID: "student1", ownerEmail: TEACHER_A, startedAt: serverTimestamp() });
  it("student can check a not-yet-existing attempt of their own", async () => {
    await assertSucceeds(getDoc(doc(stud(), "quizAttempts", "qz1_student1")));
  });
  it("student cannot peek at another student's attempt id", async () => {
    await assertFails(getDoc(doc(stud(), "quizAttempts", "qz1_student2")));
  });
  it("student can start once with server time", async () => {
    await assertSucceeds(setDoc(doc(stud(), "quizAttempts", "qz1_student1"), attempt()));
    await assertSucceeds(getDoc(doc(stud(), "quizAttempts", "qz1_student1")));
  });
  it("student cannot backdate startedAt", async () => {
    await assertFails(setDoc(doc(stud(), "quizAttempts", "qz1_student1"), { ...attempt(), startedAt: new Date(2020, 0, 1) }));
  });
  it("student cannot restart (overwrite) or delete their attempt", async () => {
    await assertSucceeds(setDoc(doc(stud(), "quizAttempts", "qz1_student1"), attempt()));
    await assertFails(setDoc(doc(stud(), "quizAttempts", "qz1_student1"), attempt()));
    await assertFails(deleteDoc(doc(stud(), "quizAttempts", "qz1_student1")));
  });
  it("student cannot create an attempt under someone else's id", async () => {
    await assertFails(setDoc(doc(stud(), "quizAttempts", "qz1_student2"), attempt()));
  });
  it("owning teacher can list + delete (allow retake); other teacher cannot list", async () => {
    await assertSucceeds(setDoc(doc(stud(), "quizAttempts", "qz1_student1"), attempt()));
    const a = ctxFor("ua", TEACHER_A);
    await assertSucceeds(getDocs(query(collection(a, "quizAttempts"), where("ownerEmail", "==", TEACHER_A), where("assignmentId", "==", "qz1"))));
    await assertFails(getDocs(query(collection(ctxFor("ub", TEACHER_B), "quizAttempts"), where("ownerEmail", "==", TEACHER_A))));
    await assertSucceeds(deleteDoc(doc(a, "quizAttempts", "qz1_student1")));
  });
});

describe("submissions: quiz answers are final for the student", () => {
  it("student CANNOT change quizAnswers after submitting", async () => {
    await testEnv.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore(), "submissions", "quizSub"), {
      ownerEmail: TEACHER_A, studentUID: "student1", status: "pending", quizAnswers: { q1: 0 },
    }));
    await assertFails(updateDoc(doc(ctxFor("student1", "s1@x.com"), "submissions", "quizSub"), { quizAnswers: { q1: 2 }, status: "pending" }));
  });
});

describe("unauthenticated access is denied", () => {
  it("anon cannot read a subject or submission", async () => {
    await assertFails(getDoc(doc(anon(), "subjects", "subjA")));
    await assertFails(getDoc(doc(anon(), "submissions", "subA_stud1")));
  });
});

describe("clientErrors: error inbox (super admin reads only)", () => {
  const stud = () => ctxFor("student1", "s1@x.com");
  const boss = () => ctxFor("admin1", SUPER_ADMIN);
  const base = (extra = {}) => ({
    message: "TypeError: x is undefined",
    uid: "student1",
    email: "s1@x.com",
    createdAt: serverTimestamp(),
    ...extra,
  });
  const full = (extra = {}) => base({
    stack: "at foo (student.js:1:2)",
    page: "student.html",
    source: "https://example.com/js/student.js",
    line: 1,
    col: 2,
    role: "student",
    userAgent: "FakeAgent/1.0",
    appVersion: "1",
    ...extra,
  });
  const create = (data) => setDoc(doc(stud(), "clientErrors", "e1"), data);
  const seed = () => testEnv.withSecurityRulesDisabled((ctx) =>
    setDoc(doc(ctx.firestore(), "clientErrors", "e1"), { message: "boom", uid: "student1" }));

  it("student can create a doc with every listed field", async () => {
    await assertSucceeds(create(full()));
  });
  it("student can create a doc with the optional fields absent", async () => {
    await assertSucceeds(create(base()));
  });
  it("strings exactly at their limits are accepted", async () => {
    await assertSucceeds(create(full({
      message: "m".repeat(500), stack: "s".repeat(2000), page: "p".repeat(300),
      source: "c".repeat(300), userAgent: "u".repeat(300),
    })));
  });
  it("anon cannot create", async () => {
    await assertFails(setDoc(doc(anon(), "clientErrors", "e1"), base()));
  });
  it("cannot create with another uid or email", async () => {
    await assertFails(create(base({ uid: "student2" })));
    await assertFails(create(base({ email: "s2@x.com" })));
  });
  it("cannot create with an extra field", async () => {
    await assertFails(create(base({ extra: "x" })));
  });
  it("cannot create with a client-set or missing createdAt", async () => {
    await assertFails(create(base({ createdAt: new Date(2020, 0, 1) })));
    const { createdAt, ...noTime } = base();
    await assertFails(create(noTime));
  });
  it("cannot create without a message", async () => {
    const { message, ...noMessage } = base();
    await assertFails(create(noMessage));
  });
  it("cannot create with an over-long string", async () => {
    const limits = { message: 500, stack: 2000, page: 300, source: 300, userAgent: 300, role: 50, appVersion: 50 };
    for (const [field, max] of Object.entries(limits)) {
      await assertFails(create(full({ [field]: "x".repeat(max + 1) })));
    }
  });
  it("cannot create with wrong field types", async () => {
    for (const field of ["message", "stack", "page", "source", "role", "userAgent", "appVersion"]) {
      await assertFails(create(full({ [field]: 5 })));
    }
    for (const field of ["line", "col"]) {
      await assertFails(create(full({ [field]: "1" })));
      await assertFails(create(full({ [field]: 1.5 })));
    }
  });
  it("student and granted teacher cannot read, list or delete", async () => {
    await seed();
    for (const db of [stud(), ctxFor("ua", TEACHER_A)]) {
      await assertFails(getDoc(doc(db, "clientErrors", "e1")));
      await assertFails(getDocs(collection(db, "clientErrors")));
      await assertFails(deleteDoc(doc(db, "clientErrors", "e1")));
    }
  });
  it("super admin can read, list and delete", async () => {
    await seed();
    await assertSucceeds(getDoc(doc(boss(), "clientErrors", "e1")));
    await assertSucceeds(getDocs(collection(boss(), "clientErrors")));
    await assertSucceeds(deleteDoc(doc(boss(), "clientErrors", "e1")));
  });
  it("nobody can update, not even the creator or super admin", async () => {
    await seed();
    for (const db of [stud(), ctxFor("ua", TEACHER_A), boss()]) {
      await assertFails(updateDoc(doc(db, "clientErrors", "e1"), { message: "changed" }));
    }
  });
});

// ---------------------------------------------------------------------------
// Access tightening: each block has the refused write and the normal action.
// ---------------------------------------------------------------------------
const s9 = () => ctxFor("student9", "s9@x.com");
const work = (over = {}) => ({
  assignmentId: "a1", studentUID: "student9", studentName: "Juan", ownerEmail: TEACHER_A,
  link: "https://x.y", code: "", codeOutput: "", photoPages: [], status: "pending",
  submittedAt: Date.now(), ...over,
});
const sub9 = () => doc(s9(), "submissions", "a1_student9");
const edit = (over = {}) => ({ link: "https://new.y", status: "pending", submittedAt: Date.now(), ...over });
const asg = (over = {}) => seed("assignments/a1", { ownerEmail: TEACHER_A, sectionId: "secA", title: "A1", ...over });

describe("work needs an approved place in the class", () => {
  const stranger = () => ctxFor("student5", "s5@x.com");
  const mine = () => work({ studentUID: "student5" });
  const ref = () => doc(stranger(), "submissions", "a1_student5");
  it("refuses no enrollment, pending enrollment and another class", async () => {
    await assertFails(setDoc(ref(), mine()));
    await seed("enrollments/secA_student5", enrolled("student5", "secA", { status: "pending" }));
    await assertFails(setDoc(ref(), mine()));
    await seed("enrollments/secB_student5", enrolled("student5", "secB"));
    await assertFails(setDoc(ref(), { ...mine(), enrollmentId: "secB_student5" }));
  });
  it("refuses pointing at someone else's enrollment", async () => {
    await assertFails(setDoc(ref(), { ...mine(), enrollmentId: "secA_student9" }));
  });
  it("accepts an approved enrollment, including one with no status field", async () => {
    const { status, ...old } = enrolled("student5");
    await seed("enrollments/secA_student5", old);
    await assertSucceeds(setDoc(ref(), mine()));
  });
  it("accepts an old random-id enrollment named by the page, for create and edit", async () => {
    await seed("enrollments/oldRandom5", enrolled("student5"));
    await assertFails(setDoc(ref(), mine()));
    await assertSucceeds(setDoc(ref(), { ...mine(), enrollmentId: "oldRandom5" }));
    await assertSucceeds(updateDoc(ref(), edit({ enrollmentId: "oldRandom5" })));
  });
  it("a removed student cannot edit their old work", async () => {
    await assertSucceeds(setDoc(sub9(), work()));
    await testEnv.withSecurityRulesDisabled((ctx) => deleteDoc(doc(ctx.firestore(), "enrollments", "secA_student9")));
    await assertFails(updateDoc(sub9(), edit()));
  });
});

describe("work closes after the due date (end of day, Philippine time)", () => {
  it("open on the due date, later, or with no due date", async () => {
    for (const dueDate of [phDate(0), phDate(1), phDate(200), ""]) {
      await testEnv.withSecurityRulesDisabled((ctx) => deleteDoc(doc(ctx.firestore(), "submissions", "a1_student9")));
      await asg({ dueDate });
      await assertSucceeds(setDoc(sub9(), work()));
      await assertSucceeds(updateDoc(sub9(), edit()));
    }
  });
  it("reads months and days with a leading zero", async () => {
    await asg({ dueDate: "2099-08-09" });
    await assertSucceeds(setDoc(sub9(), work()));
    await asg({ dueDate: "2020-09-08" });
    await assertFails(updateDoc(sub9(), edit()));
  });
  it("refuses new work and edits (pending or returned) after the deadline", async () => {
    await asg({ dueDate: phDate(-2) });
    await assertFails(setDoc(sub9(), work()));
    for (const status of ["pending", "returned"]) {
      await seed("submissions/a1_student9", work({ status }));
      await assertFails(updateDoc(sub9(), edit()));
    }
  });
  it("returned work reopens when the teacher moves the due date", async () => {
    await asg({ dueDate: phDate(3) });
    await seed("submissions/a1_student9", work({ status: "returned", returnCount: 1, finalGrade: { score: 5 } }));
    await assertSucceeds(updateDoc(sub9(), edit()));
  });
  it("asking for a redo is still possible after the deadline", async () => {
    await asg({ dueDate: phDate(-30) });
    await seed("submissions/a1_student9", work({ status: "published", finalGrade: { score: 5 } }));
    await assertSucceeds(updateDoc(sub9(), { resubmitRequested: true }));
    await assertSucceeds(updateDoc(sub9(), { resubmitRequested: false }));
    await assertFails(updateDoc(sub9(), { resubmitRequested: "x".repeat(10) }));
  });
  it("teacher and super admin can still grade and return after the deadline", async () => {
    await asg({ dueDate: phDate(-30) });
    await seed("submissions/a1_student9", work());
    await assertSucceeds(updateDoc(doc(ctxFor("ua", TEACHER_A), "submissions", "a1_student9"), { status: "returned", returnCount: 1 }));
    await assertSucceeds(updateDoc(doc(ctxFor("adm", SUPER_ADMIN), "submissions", "a1_student9"), { status: "published" }));
  });
});

describe("submittedAt is the time of the write", () => {
  it("refuses a missing, backdated, future or non-number time", async () => {
    const { submittedAt, ...none } = work();
    await assertFails(setDoc(sub9(), none));
    for (const t of [1, Date.now() - 25 * 3600e3, Date.now() + 25 * 3600e3, "today"]) {
      await assertFails(setDoc(sub9(), work({ submittedAt: t })));
    }
  });
  it("tolerates work queued offline and a wrong phone clock", async () => {
    await assertSucceeds(setDoc(sub9(), work({ submittedAt: Date.now() - 20 * 3600e3 })));
    await assertSucceeds(updateDoc(sub9(), edit({ submittedAt: Date.now() + 20 * 3600e3 })));
  });
  it("an edit must restamp it", async () => {
    await seed("submissions/a1_student9", work({ submittedAt: 1 }));
    await assertFails(updateDoc(sub9(), { link: "https://new.y", status: "pending" }));
    await assertFails(updateDoc(sub9(), edit({ submittedAt: 2 })));
    await assertSucceeds(updateDoc(sub9(), edit()));
  });
});

describe("a teacher stays inside their own classes", () => {
  const a = () => ctxFor("ua", TEACHER_A);
  const b = () => ctxFor("ub", TEACHER_B);
  it("assignments are created only in an owned section", async () => {
    await assertFails(addDoc(collection(b(), "assignments"), { ownerEmail: TEACHER_B, sectionId: "secA" }));
    await assertFails(addDoc(collection(b(), "assignments"), { ownerEmail: TEACHER_B, sectionId: "secLegacy" }));
    await assertFails(addDoc(collection(b(), "assignments"), { ownerEmail: TEACHER_B, sectionId: "missing" }));
    await assertSucceeds(addDoc(collection(a(), "assignments"), { ownerEmail: TEACHER_A, sectionId: "secA" }));
  });
  it("an assignment cannot be moved into another teacher's section", async () => {
    await assertFails(updateDoc(doc(b(), "assignments", "a2"), { sectionId: "secA" }));
    await assertSucceeds(updateDoc(doc(b(), "assignments", "a2"), { title: "New", sectionId: "secB" }));
  });
  it("super admin can create for any teacher and in legacy sections", async () => {
    const boss = ctxFor("adm", SUPER_ADMIN);
    await assertSucceeds(addDoc(collection(boss, "assignments"), { ownerEmail: TEACHER_A, sectionId: "secA" }));
    await assertSucceeds(addDoc(collection(boss, "assignments"), { ownerEmail: SUPER_ADMIN, sectionId: "secLegacy" }));
  });
  it("a join code belonging to someone else cannot be taken over", async () => {
    await seed("joinCodes/ABC123", { sectionId: "secA", ownerEmail: TEACHER_A });
    await assertFails(setDoc(doc(b(), "joinCodes", "ABC123"), { sectionId: "secB", ownerEmail: TEACHER_B }));
    await assertSucceeds(setDoc(doc(a(), "joinCodes", "ABC123"), { sectionId: "secA", ownerEmail: TEACHER_A }));
    await assertSucceeds(setDoc(doc(ctxFor("adm", SUPER_ADMIN), "joinCodes", "ABC123"), { sectionId: "secA", ownerEmail: TEACHER_A }));
  });
});

describe("quiz: started first, handed in once", () => {
  const attemptRef = () => doc(s9(), "quizAttempts", "a1_student9");
  const attempt = (over = {}) => ({ assignmentId: "a1", studentUID: "student9", studentName: "Juan", ownerEmail: TEACHER_A, startedAt: serverTimestamp(), ...over });
  const quizWork = (over = {}) => work({ link: "", quizAnswers: { q1: "a" }, quizServed: ["q1"], quizLog: { leftCount: 0 }, quizSubmittedAt: serverTimestamp(), ...over });
  const quizAsg = (over = {}) => asg({ allowedFileTypes: "quiz", ...over });

  it("start needs a real assignment, its real owner, membership and an open deadline", async () => {
    await quizAsg();
    await assertFails(setDoc(doc(s9(), "quizAttempts", "ghost_student9"), attempt({ assignmentId: "ghost" })));
    await assertFails(setDoc(attemptRef(), attempt({ ownerEmail: TEACHER_B })));
    await assertFails(setDoc(doc(ctxFor("student5", "s5@x.com"), "quizAttempts", "a1_student5"), attempt({ studentUID: "student5" })));
    await quizAsg({ dueDate: phDate(-2) });
    await assertFails(setDoc(attemptRef(), attempt()));
    await quizAsg({ dueDate: phDate(0) });
    await assertSucceeds(setDoc(attemptRef(), attempt()));
  });
  it("refuses a start record with an id field, and accepts it without one", async () => {
    await quizAsg();
    await assertFails(setDoc(attemptRef(), attempt({ id: "other" })));
    await assertSucceeds(setDoc(attemptRef(), attempt()));
  });
  it("start works with an old random-id enrollment", async () => {
    await quizAsg();
    await seed("enrollments/oldRandom5", enrolled("student5"));
    await assertSucceeds(setDoc(doc(ctxFor("student5", "s5@x.com"), "quizAttempts", "a1_student5"),
      attempt({ studentUID: "student5", enrollmentId: "oldRandom5" })));
  });
  it("legacy quiz with no ownerEmail starts under the super admin", async () => {
    await seed("assignments/aLegacy", { sectionId: "secLegacy", allowedFileTypes: "quiz" });
    await assertSucceeds(setDoc(doc(s9(), "quizAttempts", "aLegacy_student9"), attempt({ assignmentId: "aLegacy", ownerEmail: SUPER_ADMIN })));
  });
  it("answers need a started attempt, with or without the answer field", async () => {
    await quizAsg();
    await assertFails(setDoc(sub9(), quizWork()));
    await assertFails(setDoc(sub9(), work()));
    await assertSucceeds(setDoc(attemptRef(), attempt()));
    await assertSucceeds(setDoc(sub9(), quizWork()));
  });
  it("a quiz started before the deadline can still be handed in after it", async () => {
    await quizAsg({ dueDate: phDate(-2) });
    await seed("quizAttempts/a1_student9", { assignmentId: "a1", studentUID: "student9", ownerEmail: TEACHER_A });
    await assertSucceeds(setDoc(sub9(), quizWork({ quizAnswers: {} })));
  });
  it("refuses a chosen quizSubmittedAt and a quizLog that is not a map", async () => {
    await quizAsg();
    await seed("quizAttempts/a1_student9", { assignmentId: "a1", studentUID: "student9", ownerEmail: TEACHER_A });
    await assertFails(setDoc(sub9(), quizWork({ quizSubmittedAt: new Date(2020, 0, 1) })));
    await assertFails(setDoc(sub9(), quizWork({ quizLog: "none" })));
    await assertFails(setDoc(sub9(), quizWork({ quizLog: [1] })));
  });
  it("the student cannot delete a handed-in quiz; the teacher can allow a retake", async () => {
    await quizAsg();
    await seed("quizAttempts/a1_student9", { assignmentId: "a1", studentUID: "student9", ownerEmail: TEACHER_A });
    await seed("submissions/a1_student9", quizWork({ quizSubmittedAt: new Date() }));
    await assertFails(deleteDoc(sub9()));
    const a = ctxFor("ua", TEACHER_A);
    await assertSucceeds(deleteDoc(doc(a, "submissions", "a1_student9")));
    await assertSucceeds(deleteDoc(doc(a, "quizAttempts", "a1_student9")));
    await assertSucceeds(setDoc(attemptRef(), attempt()));
    await assertSucceeds(setDoc(sub9(), quizWork()));
  });
});

describe("graded work stays", () => {
  it("the student cannot delete a submission that has a grade", async () => {
    await seed("submissions/a1_student9", work({ finalGrade: { score: 5 } }));
    await assertFails(deleteDoc(sub9()));
    await assertSucceeds(deleteDoc(doc(ctxFor("ua", TEACHER_A), "submissions", "a1_student9")));
  });
  it("an old random-id submission with no grade can still be removed or edited", async () => {
    await seed("submissions/oldRandomSub", work());
    await assertSucceeds(updateDoc(doc(s9(), "submissions", "oldRandomSub"), edit()));
    await assertSucceeds(deleteDoc(doc(s9(), "submissions", "oldRandomSub")));
  });
});

describe("names and emails a student writes", () => {
  const bad = [5, { a: 1 }, ["x"], "n".repeat(200)];
  it("submission studentName is short text", async () => {
    for (const studentName of bad) await assertFails(setDoc(sub9(), work({ studentName })));
    await assertSucceeds(setDoc(sub9(), work({ studentName: "n".repeat(199) })));
  });
  it("quiz attempt studentName is short text", async () => {
    for (const studentName of bad) {
      await assertFails(setDoc(doc(s9(), "quizAttempts", "a1_student9"),
        { assignmentId: "a1", studentUID: "student9", ownerEmail: TEACHER_A, studentName, startedAt: serverTimestamp() }));
    }
  });
  it("enrollment name is short text and the email is the sign-in email", async () => {
    const db = ctxFor("student5", "s5@x.com");
    const ref = doc(db, "enrollments", "secA_student5");
    const join = (over) => ({ studentUID: "student5", sectionId: "secA", ownerEmail: TEACHER_A, studentName: "Ana", studentEmail: "s5@x.com", status: "pending", ...over });
    for (const studentName of bad) await assertFails(setDoc(ref, join({ studentName })));
    await assertFails(setDoc(ref, join({ studentEmail: "other@x.com" })));
    await assertFails(setDoc(ref, join({ studentEmail: 5 })));
    await assertSucceeds(setDoc(ref, join({ studentEmail: "S5@X.com" })));
  });
});

describe("class lists and quiz questions are private", () => {
  const teacherA = () => ctxFor("ua", TEACHER_A);
  const teacherB = () => ctxFor("ub", TEACHER_B);
  const member = () => ctxFor("student9", "s9@x.com");
  const stranger = () => ctxFor("nobody", "nobody@x.com");
  const admin = () => ctxFor("adm", SUPER_ADMIN);
  const priv = { ownerEmail: TEACHER_A, joinCode: "AAAAAA", roster: [{ name: "PEDRO PENDUKO", gender: "Male" }] };
  const items = { ownerEmail: TEACHER_A, questions: [{ id: "q1", type: "tf", prompt: "P" }] };
  const quizMeta = { secondsPerItem: 60, drawCount: 0, questionCount: 1 };

  beforeEach(async () => {
    await seed("classPrivate/secA", priv);
    await seed("classPrivate/secB", { ownerEmail: TEACHER_B, joinCode: "BBBBBB", roster: [] });
    await seed("quizItems/a1", items);
    await seed("joinCodes/AAAAAA", { sectionId: "secA", ownerEmail: TEACHER_A, names: ["PEDRO PENDUKO"] });
    await seed("sections/secOld", { ownerEmail: TEACHER_A, subjectId: "subjA", sectionName: "Old", joinCode: "OLDOLD", roster: ["PEDRO PENDUKO"] });
    await seed("assignments/qOld", { ownerEmail: TEACHER_A, sectionId: "secA", title: "Old quiz", allowedFileTypes: "quiz", quiz: { secondsPerItem: 60, questions: items.questions } });
    await seed("assignments/qNew", { ownerEmail: TEACHER_A, sectionId: "secA", title: "New quiz", allowedFileTypes: "quiz", quiz: quizMeta });
  });

  describe("classPrivate", () => {
    it("is closed to signed out, strangers, class members and other teachers", async () => {
      for (const db of [anon(), stranger(), member(), teacherB()]) {
        await assertFails(getDoc(doc(db, "classPrivate", "secA")));
        await assertFails(getDocs(collection(db, "classPrivate")));
        await assertFails(getDocs(query(collection(db, "classPrivate"), where("ownerEmail", "==", TEACHER_A))));
        await assertFails(setDoc(doc(db, "classPrivate", "secA"), priv));
        await assertFails(updateDoc(doc(db, "classPrivate", "secA"), { roster: [] }));
        await assertFails(deleteDoc(doc(db, "classPrivate", "secA")));
      }
    });
    it("is open to the owner: get, list, write, delete", async () => {
      const db = teacherA();
      await assertSucceeds(getDoc(doc(db, "classPrivate", "secA")));
      await assertSucceeds(getDocs(query(collection(db, "classPrivate"), where("ownerEmail", "==", TEACHER_A))));
      await assertSucceeds(updateDoc(doc(db, "classPrivate", "secA"), { roster: [] }));
      await assertSucceeds(deleteDoc(doc(db, "classPrivate", "secA")));
    });
    it("is open to the super admin", async () => {
      await assertSucceeds(getDoc(doc(admin(), "classPrivate", "secA")));
      await assertSucceeds(getDocs(collection(admin(), "classPrivate")));
      await assertSucceeds(setDoc(doc(admin(), "classPrivate", "secA"), priv));
    });
    it("lets the owner ask for a record that does not exist yet", async () => {
      await assertSucceeds(getDoc(doc(teacherA(), "classPrivate", "secOld")));
      await assertFails(getDoc(doc(teacherB(), "classPrivate", "secOld")));
      await assertFails(getDoc(doc(stranger(), "classPrivate", "secOld")));
    });
    it("must carry the section's real owner", async () => {
      await assertFails(setDoc(doc(teacherB(), "classPrivate", "secOld"), { ...priv, ownerEmail: TEACHER_B }));
      await assertFails(setDoc(doc(admin(), "classPrivate", "secOld"), { ...priv, ownerEmail: TEACHER_B }));
      await assertFails(updateDoc(doc(teacherA(), "classPrivate", "secA"), { ownerEmail: TEACHER_B }));
      await assertSucceeds(setDoc(doc(teacherA(), "classPrivate", "secOld"), priv));
    });
  });

  describe("quizItems", () => {
    it("is closed to signed out, strangers, members who have not started, and other teachers", async () => {
      for (const db of [anon(), stranger(), member(), teacherB()]) {
        await assertFails(getDoc(doc(db, "quizItems", "a1")));
        await assertFails(getDocs(collection(db, "quizItems")));
        await assertFails(setDoc(doc(db, "quizItems", "a1"), items));
        await assertFails(updateDoc(doc(db, "quizItems", "a1"), { questions: [] }));
        await assertFails(deleteDoc(doc(db, "quizItems", "a1")));
      }
    });
    it("opens to a student once their attempt exists, read only", async () => {
      await seed("quizAttempts/a1_student9", { assignmentId: "a1", studentUID: "student9", ownerEmail: TEACHER_A });
      await assertSucceeds(getDoc(doc(member(), "quizItems", "a1")));
      await assertFails(setDoc(doc(member(), "quizItems", "a1"), items));
      await assertFails(getDocs(collection(member(), "quizItems")));
      await assertFails(getDoc(doc(stranger(), "quizItems", "a1")));
      // A quiz that has not been moved yet: asking is allowed, so the page can fall back.
      await seed("quizAttempts/qOld_student9", { assignmentId: "qOld", studentUID: "student9", ownerEmail: TEACHER_A });
      await assertSucceeds(getDoc(doc(member(), "quizItems", "qOld")));
    });
    it("is open to the owner and the super admin", async () => {
      await assertSucceeds(getDoc(doc(teacherA(), "quizItems", "a1")));
      await assertSucceeds(getDoc(doc(teacherA(), "quizItems", "qOld")));
      await assertSucceeds(setDoc(doc(teacherA(), "quizItems", "a1"), items));
      await assertSucceeds(getDocs(query(collection(teacherA(), "quizItems"), where("ownerEmail", "==", TEACHER_A))));
      await assertSucceeds(getDoc(doc(admin(), "quizItems", "a1")));
      await assertSucceeds(deleteDoc(doc(teacherA(), "quizItems", "a1")));
    });
    it("can only be written by the owner of the assignment", async () => {
      await assertFails(setDoc(doc(teacherB(), "quizItems", "qOld"), { ...items, ownerEmail: TEACHER_B }));
      await assertFails(setDoc(doc(teacherA(), "quizItems", "a2"), items));
      await assertFails(setDoc(doc(teacherA(), "quizItems", "nothing"), items));
      await assertSucceeds(setDoc(doc(teacherA(), "quizItems", "qOld"), items));
    });
    it("is created and deleted together with its assignment", async () => {
      const db = teacherA();
      const make = writeBatch(db);
      make.set(doc(db, "assignments", "qBatch"), { ownerEmail: TEACHER_A, sectionId: "secA", title: "B", quiz: quizMeta });
      make.set(doc(db, "quizKeys", "qBatch"), { assignmentId: "qBatch", ownerEmail: TEACHER_A, answers: {}, v: 2 });
      make.set(doc(db, "quizItems", "qBatch"), items);
      await assertSucceeds(make.commit());
      const drop = writeBatch(db);
      drop.delete(doc(db, "assignments", "qBatch"));
      drop.delete(doc(db, "quizItems", "qBatch"));
      await assertSucceeds(drop.commit());
      const plain = writeBatch(db); // an assignment that never had questions
      plain.delete(doc(db, "assignments", "a1"));
      plain.delete(doc(db, "quizItems", "none"));
      await assertSucceeds(plain.commit());
    });
  });

  describe("class lists and questions cannot go back onto the open records", () => {
    it("refuses creating a section that carries a list or a code", async () => {
      const base = { ownerEmail: TEACHER_A, subjectId: "subjA", sectionName: "N" };
      for (const db of [teacherA(), admin()]) {
        await assertFails(addDoc(collection(db, "sections"), { ...base, joinCode: "ZZZZZZ" }));
        await assertFails(addDoc(collection(db, "sections"), { ...base, roster: [] }));
      }
      await assertSucceeds(addDoc(collection(teacherA(), "sections"), base));
    });
    it("refuses adding or changing them, moved or not", async () => {
      for (const db of [teacherA(), admin()]) {
        await assertFails(updateDoc(doc(db, "sections", "secA"), { roster: ["X"] }));
        await assertFails(updateDoc(doc(db, "sections", "secA"), { joinCode: "ZZZZZZ" }));
        await assertFails(updateDoc(doc(db, "sections", "secOld"), { roster: ["X"] }));
        await assertFails(updateDoc(doc(db, "sections", "secOld"), { joinCode: "ZZZZZZ" }));
        await assertFails(updateDoc(doc(db, "assignments", "qNew"), { "quiz.questions": items.questions }));
        await assertFails(updateDoc(doc(db, "assignments", "qOld"), { "quiz.questions": [] }));
        await assertFails(updateDoc(doc(db, "assignments", "a1"), { quiz: { questions: items.questions } }));
      }
      await assertFails(addDoc(collection(teacherA(), "assignments"), { ownerEmail: TEACHER_A, sectionId: "secA", quiz: { questions: [] } }));
    });
    it("keeps normal actions working on records not moved yet, and allows removal", async () => {
      const db = teacherA();
      await assertSucceeds(updateDoc(doc(db, "sections", "secOld"), { sectionName: "Renamed", assignmentsVersion: 2 }));
      await assertSucceeds(updateDoc(doc(db, "assignments", "qOld"), { title: "Renamed", dueDate: "2099-01-01" }));
      await assertSucceeds(updateDoc(doc(db, "assignments", "qOld"), { quiz: quizMeta }));
      await assertSucceeds(updateDoc(doc(db, "sections", "secOld"), { roster: deleteField(), joinCode: deleteField() }));
      await assertSucceeds(getDoc(doc(stranger(), "sections", "secOld")));
    });
    it("creates a section, its private record and its code in one batch", async () => {
      for (const [db, code] of [[teacherA(), "CCCCCC"], [admin(), "DDDDDD"]]) {
        const ref = doc(collection(db, "sections"));
        const b = writeBatch(db);
        b.set(ref, { ownerEmail: TEACHER_A, subjectId: "subjA", sectionName: "N" });
        b.set(doc(db, "classPrivate", ref.id), { ownerEmail: TEACHER_A, joinCode: code, roster: [] });
        b.set(doc(db, "joinCodes", code), { sectionId: ref.id, ownerEmail: TEACHER_A, names: [] });
        await assertSucceeds(b.commit());
      }
    });
  });

  describe("join codes only point to the teacher's own section", () => {
    it("refuses another teacher's section, on create and on update", async () => {
      await assertFails(setDoc(doc(teacherB(), "joinCodes", "EEEEEE"), { sectionId: "secA", ownerEmail: TEACHER_B }));
      await assertFails(setDoc(doc(teacherB(), "joinCodes", "EEEEEE"), { sectionId: "nothing", ownerEmail: TEACHER_B }));
      await seed("joinCodes/BBBBBB", { sectionId: "secB", ownerEmail: TEACHER_B });
      await assertFails(updateDoc(doc(teacherB(), "joinCodes", "BBBBBB"), { sectionId: "secA" }));
      await assertSucceeds(updateDoc(doc(teacherB(), "joinCodes", "BBBBBB"), { names: ["X"] }));
    });
    it("can be read by code, but listed by its owner only", async () => {
      await assertSucceeds(getDoc(doc(stranger(), "joinCodes", "AAAAAA")));
      await assertFails(getDoc(doc(anon(), "joinCodes", "AAAAAA")));
      await assertFails(getDocs(collection(stranger(), "joinCodes")));
      await assertFails(updateDoc(doc(member(), "joinCodes", "AAAAAA"), { names: [] }));
      await assertSucceeds(updateDoc(doc(teacherA(), "joinCodes", "AAAAAA"), { names: [] }));
    });
  });
});

// Each operation is refused for the unverified token, then succeeds for the
// same account once verified, so the refusal can only come from the email check.
describe.each([
  ["email_verified false", { email_verified: false }],
  ["no email_verified field", {}],
])("unverified email is refused (%s)", (_label, claims) => {
  async function onlyWhenVerified(uid, email, ops) {
    const unverified = unverifiedCtx(uid, email, claims);
    for (const op of ops) await assertFails(op(unverified));
    const verified = ctxFor(uid, email);
    for (const op of ops) await assertSucceeds(op(verified));
  }

  it("a granted teacher's email cannot read or write that teacher's data", async () => {
    await onlyWhenVerified("ua", TEACHER_A, [
      (db) => getDoc(doc(db, "teachers", TEACHER_A)),
      (db) => getDoc(doc(db, "submissions", "subA_stud1")),
      (db) => getDocs(query(collection(db, "submissions"), where("ownerEmail", "==", TEACHER_A))),
      (db) => getDocs(query(collection(db, "subjects"), where("ownerEmail", "==", TEACHER_A))),
      (db) => addDoc(collection(db, "subjects"), { ownerEmail: TEACHER_A, name: "New" }),
      (db) => updateDoc(doc(db, "subjects", "subjA"), { name: "Renamed" }),
      (db) => setDoc(doc(db, "settings", TEACHER_A), { ownerEmail: TEACHER_A, currentTerm: "3" }),
      (db) => updateDoc(doc(db, "submissions", "subA_stud1"), { status: "published" }),
      (db) => deleteDoc(doc(db, "submissions", "subA_stud1")),
    ]);
  });

  it("a super admin's email gets no admin access", async () => {
    await onlyWhenVerified("adm", SUPER_ADMIN, [
      (db) => getDoc(doc(db, "submissions", "subA_stud1")),
      (db) => getDocs(collection(db, "subjects")),
      (db) => getDocs(collection(db, "teachers")),
      (db) => getDocs(collection(db, "clientErrors")),
      (db) => setDoc(doc(db, "teachers", "new@x.com"), { email: "new@x.com" }),
      (db) => updateDoc(doc(db, "assignments", "a1"), { title: "Renamed" }),
      (db) => updateDoc(doc(db, "sections", "secLegacy"), { sectionName: "Renamed" }),
      (db) => deleteDoc(doc(db, "teachers", TEACHER_B)),
    ]);
  });

  it("an invited student's email cannot read the invite or enroll as approved", async () => {
    await seed("invites/secA_s1@x.com", {
      studentEmail: "s1@x.com", sectionId: "secA", ownerEmail: TEACHER_A, studentName: "Juan",
    });
    await onlyWhenVerified("student1", "s1@x.com", [
      (db) => getDoc(doc(db, "invites", "secA_s1@x.com")),
      (db) => getDocs(query(collection(db, "invites"), where("studentEmail", "==", "s1@x.com"))),
      (db) => setDoc(doc(db, "enrollments", "secA_student1"), enrolled("student1", "secA", { studentEmail: "s1@x.com" })),
      (db) => deleteDoc(doc(db, "invites", "secA_s1@x.com")),
    ]);
  });

  it("an ordinary student can do nothing", async () => {
    await seed("submissions/ownSub9", work());
    await onlyWhenVerified("student9", "s9@x.com", [
      (db) => getDoc(doc(db, "subjects", "subjA")),
      (db) => getDoc(doc(db, "sections", "secA")),
      (db) => getDoc(doc(db, "settings", TEACHER_A)),
      (db) => getDoc(doc(db, "assignments", "a1")),
      (db) => getDocs(query(collection(db, "enrollments"), where("studentUID", "==", "student9"))),
      (db) => getDoc(doc(db, "submissions", "ownSub9")),
      (db) => setDoc(doc(db, "submissions", "a1_student9"), work()),
      (db) => updateDoc(doc(db, "submissions", "ownSub9"), edit()),
      (db) => setDoc(doc(db, "enrollments", "secB_student9"),
        enrolled("student9", "secB", { ownerEmail: TEACHER_B, studentEmail: "s9@x.com", status: "pending" })),
      (db) => setDoc(doc(db, "clientErrors", "e1"),
        { message: "boom", uid: "student9", email: "s9@x.com", createdAt: serverTimestamp() }),
      (db) => deleteDoc(doc(db, "submissions", "ownSub9")),
    ]);
  });
});

describe("audit gaps: invites, quiz start records, served items", () => {
  const a = () => ctxFor("ua", TEACHER_A);
  const b = () => ctxFor("ub", TEACHER_B);
  const invite = (over = {}) => ({ studentEmail: "s1@x.com", studentName: "Juan", sectionId: "secA", ownerEmail: TEACHER_A, ...over });
  const putInvite = (db, id, data) => setDoc(doc(db, "invites", id), data);
  const started = () => seed("quizAttempts/a1_student9", { assignmentId: "a1", studentUID: "student9", ownerEmail: TEACHER_A });
  const attempt = () => ({ assignmentId: "a1", studentUID: "student9", studentName: "Juan", ownerEmail: TEACHER_A, startedAt: serverTimestamp() });
  const answers = (served) => work({ link: "", quizAnswers: { q1: "a" }, quizServed: served, quizLog: {}, quizSubmittedAt: serverTimestamp() });

  describe("an invite stays inside the teacher's own section", () => {
    it("another teacher cannot invite into my section", async () => {
      await assertFails(putInvite(b(), "secA_s1@x.com", invite({ ownerEmail: TEACHER_B })));
    });
    it("an invite id cannot name a different section than its data", async () => {
      await assertFails(putInvite(b(), "secA_s1@x.com", invite({ sectionId: "secB", ownerEmail: TEACHER_B })));
    });
    it("an underscore cannot make one section's invite read as another's", async () => {
      await seed("sections/secA_juan", { ownerEmail: TEACHER_B });
      await assertFails(putInvite(b(), "secA_juan_cruz@x.com",
        invite({ sectionId: "secA_juan", studentEmail: "cruz@x.com", ownerEmail: TEACHER_B })));
    });
    it("the owner and the super admin can still invite", async () => {
      await assertSucceeds(putInvite(a(), "secA_s1@x.com", invite()));
      await assertSucceeds(putInvite(a(), "secA_juan_cruz@x.com", invite({ studentEmail: "juan_cruz@x.com" })));
      const boss = ctxFor("adm", SUPER_ADMIN);
      await assertSucceeds(putInvite(boss, "secA_s2@x.com", invite({ studentEmail: "s2@x.com" })));
      await assertSucceeds(putInvite(boss, "secLegacy_s2@x.com",
        invite({ sectionId: "secLegacy", studentEmail: "s2@x.com", ownerEmail: SUPER_ADMIN })));
    });
  });

  describe("a start record is only for quizzes", () => {
    it("cannot start an assignment that is not a quiz", async () => {
      await asg();
      await assertFails(setDoc(doc(s9(), "quizAttempts", "a1_student9"), attempt()));
    });
    it("an existing start record does not reopen a closed non-quiz assignment", async () => {
      await asg({ dueDate: phDate(-2) });
      await started();
      await assertFails(setDoc(sub9(), work()));
      await assertFails(setDoc(sub9(), answers(["q1"])));
    });
  });

  describe("served items are listed once", () => {
    beforeEach(async () => {
      await asg({ allowedFileTypes: "quiz" });
      await started();
    });
    it("refuses a repeated item", async () => {
      await assertFails(setDoc(sub9(), answers(["q1", "q1"])));
    });
    it("refuses a served list that is not a list", async () => {
      await assertFails(setDoc(sub9(), answers("q1")));
    });
    it("accepts different items", async () => {
      await assertSucceeds(setDoc(sub9(), answers(["q2", "q1"])));
    });
  });
});

// ---------- Lesson Planner (runs 2a to 4): the site owner only ----------
describe("lesson planner collections", () => {
  // A second entry in isSuperAdmin()'s list: a super admin who is not the owner.
  const OTHER_SUPER = MADE_UP_SUPER;
  const JOB = "AbCdEfGhIjKlMnOpQrSt";
  const DONE_CHECK = "DoneCheckJob12345678";
  const owner = () => ctxFor("uidOwner", SUPER_ADMIN);

  const plan = (over = {}) => ({
    ownerEmail: SUPER_ADMIN, sectionId: "planSec", term: "Term 9", schoolYear: "2090-2091",
    termStart: "2090-01-02", termEnd: "", classDays: [1, 3], noClass: [], days: [],
    updatedAt: serverTimestamp(), rev: 1, ...over,
  });
  const PARAMS = {
    splitBow: { text: "Week 1 sample", fileName: "sample.docx" },
    makeItem: { kind: "module", taskType: "", points: 0, dueDate: "", note: "" },
    checkAll: {},
    undoPublish: { jobId: DONE_CHECK },
  };
  const job = (type = "splitBow", over = {}) => ({
    ownerEmail: SUPER_ADMIN, uid: "uidOwner", type, sectionId: "planSec",
    ...(type === "makeItem" ? { dayId: "abc123def456" } : {}),
    state: "waiting", params: PARAMS[type] ?? {},
    createdAt: serverTimestamp(), updatedAt: serverTimestamp(), ...over,
  });
  const stored = (state, over = {}) => ({
    ownerEmail: SUPER_ADMIN, uid: "uidOwner", type: "makeItem", sectionId: "planSec", dayId: "abc123def456",
    state, params: PARAMS.makeItem, preview: { title: "t" }, previewHash: "hash1", ...over,
  });
  const review = () => ({ ownerEmail: SUPER_ADMIN, rows: [{ id: "a", score: 1 }], rev: 1 });

  beforeEach(async () => {
    await seed("sections/planSec", { ownerEmail: SUPER_ADMIN, subjectId: "s", sectionName: "Sample" });
    await seed("sections/legacySec", { subjectId: "s", sectionName: "Old" });
    await seed("sections/otherSec", { ownerEmail: TEACHER_A, subjectId: "s", sectionName: "Theirs" });
    await seed("teachers/" + TEACHER_A, { email: TEACHER_A });
    await seed("agentJobs/" + DONE_CHECK, stored("done", { type: "checkAll" }));
  });

  const planRef = (db, id = "planSec") => doc(db, "lessonPlans", id);
  const jobRef = (db, id = JOB) => doc(db, "agentJobs", id);

  it("refuses everyone but the owner on all four collections", async () => {
    await seed("lessonPlans/planSec", plan({ updatedAt: new Date() }));
    await seed("agentJobs/" + JOB, stored("ready"));
    await seed("agentReviews/" + JOB, review());
    await seed("agentStatus/" + SUPER_ADMIN, { lastSeen: new Date() });
    const others = [
      ctxFor("student9", "s9@x.com"), ctxFor("uidA", TEACHER_A), ctxFor("uid2", OTHER_SUPER),
      anon(), unverifiedCtx("uidOwner", SUPER_ADMIN),
    ];
    for (const db of others) {
      for (const [col, id] of [["lessonPlans", "planSec"], ["agentJobs", JOB], ["agentReviews", JOB], ["agentStatus", SUPER_ADMIN]]) {
        await assertFails(getDoc(doc(db, col, id)));
        await assertFails(getDocs(collection(db, col)));
        await assertFails(getDocs(query(collection(db, col), where("ownerEmail", "==", SUPER_ADMIN))));
        await assertFails(setDoc(doc(db, col, "newdoc00000000000000"), { ownerEmail: SUPER_ADMIN }));
        await assertFails(updateDoc(doc(db, col, id), { updatedAt: serverTimestamp() }));
        await assertFails(deleteDoc(doc(db, col, id)));
      }
      await assertFails(setDoc(planRef(db), plan({ rev: 2 })));
      await assertFails(setDoc(jobRef(db, "ZzZzZzZzZzZzZzZzZzZz"), job()));
    }
  });

  it("lessonPlans: the owner reads a missing plan and creates rev 1, legacy section too", async () => {
    await assertSucceeds(getDoc(planRef(owner())));
    await assertSucceeds(setDoc(planRef(owner()), plan()));
    await assertSucceeds(getDoc(planRef(owner())));
    await assertSucceeds(setDoc(planRef(owner(), "legacySec"), plan({ sectionId: "legacySec" })));
    await assertSucceeds(setDoc(planRef(owner()), plan({ rev: 2 })));
    await assertSucceeds(deleteDoc(planRef(owner())));
  });

  it("lessonPlans: refuses bad creates", async () => {
    const bad = [
      ["otherSec", plan({ sectionId: "otherSec" })],
      ["nope", plan({ sectionId: "nope" })],
      ["planSec", plan({ sectionId: "legacySec" })],
      ["planSec", plan({ ownerEmail: TEACHER_A })],
      ["planSec", plan({ rev: 2 })],
      ["planSec", plan({ updatedAt: new Date() })],
      ["planSec", plan({ extra: 1 })],
      ["planSec", (({ term, ...rest }) => rest)(plan())],
      ["planSec", plan({ days: Array.from({ length: 301 }, (_, i) => ({ i })) })],
      ["planSec", plan({ termStart: "Jan 2" })],
      ["planSec", plan({ classDays: [9] })],
    ];
    for (const [id, data] of bad) await assertFails(setDoc(planRef(owner(), id), data));
  });

  it("lessonPlans: rev must go up by one, so a second tab is refused", async () => {
    await assertSucceeds(setDoc(planRef(owner()), plan()));
    await assertFails(setDoc(planRef(owner()), plan({ rev: 1 })));
    await assertFails(setDoc(planRef(owner()), plan({ rev: 3 })));
    await assertSucceeds(setDoc(planRef(owner()), plan({ rev: 2 })));
    await assertFails(setDoc(planRef(owner()), plan({ rev: 2, term: "Term 8" })));
  });

  it("agentJobs: the owner creates each listed type", async () => {
    let n = 0;
    for (const type of ["splitBow", "makeItem", "checkAll", "undoPublish"]) {
      await assertSucceeds(setDoc(jobRef(owner(), `Job${n++}`.padEnd(20, "x")), job(type)));
    }
  });

  it("agentJobs: refuses bad creates", async () => {
    const bad = [
      job("shell"), job("splitBow", { state: "approved" }), job("splitBow", { createdAt: new Date() }),
      job("splitBow", { uid: "someone" }), job("splitBow", { ownerEmail: TEACHER_A }),
      job("splitBow", { params: { text: "x".repeat(60001), fileName: "a.docx" } }),
      job("splitBow", { params: { text: "", fileName: "a.docx" } }),
      job("makeItem", { params: { ...PARAMS.makeItem, note: "x".repeat(501) } }),
      job("makeItem", { params: { ...PARAMS.makeItem, points: -1 } }),
      job("checkAll", { params: { cmd: "x" } }),
      job("splitBow", { sectionId: "otherSec" }),
      job("undoPublish", { params: { jobId: JOB } }),
      ...["preview", "previewHash", "step", "result", "claim", "sendStartedAt"].map((k) => job("splitBow", { [k]: "x" })),
    ];
    for (const data of bad) await assertFails(setDoc(jobRef(owner()), data));
    await assertFails(setDoc(jobRef(owner(), "short"), job()));
  });

  const STATES = ["waiting", "working", "ready", "needs", "approved", "sending", "done", "cancelled"];
  const moveTo = (to) => ({
    state: to, updatedAt: serverTimestamp(),
    ...(to === "approved" ? { approvedHash: "hash1", approvedAt: serverTimestamp() } : {}),
  });
  for (const started of [false, true]) {
    it(`agentJobs: only the listed state moves pass (sending ${started ? "started" : "not started"})`, async () => {
      const allowed = started
        ? ["ready>approved", "needs>approved"]
        : ["waiting>cancelled", "ready>cancelled", "needs>cancelled", "approved>cancelled",
           "needs>waiting", "ready>approved", "needs>approved"];
      for (const from of STATES) {
        for (const to of STATES) {
          await seed("agentJobs/" + JOB, stored(from, started ? { sendStartedAt: new Date() } : {}));
          const attempt = updateDoc(jobRef(owner()), moveTo(to));
          await (allowed.includes(`${from}>${to}`) ? assertSucceeds(attempt) : assertFails(attempt))
            .catch((e) => { throw new Error(`${from} to ${to}: ${e.message}`); });
        }
      }
    }, 30000);
  }

  it("agentJobs: a recorded step also blocks cancel and retry", async () => {
    for (const to of ["cancelled", "waiting"]) {
      await seed("agentJobs/" + JOB, stored("needs", { step: "uploaded" }));
      await assertFails(updateDoc(jobRef(owner()), moveTo(to)));
    }
  });

  it("agentJobs: approve is refused without the exact preview", async () => {
    const tries = [
      [stored("ready"), { ...moveTo("approved"), approvedHash: "other" }],
      [stored("ready", { previewHash: "" }), { ...moveTo("approved"), approvedHash: "" }],
      [stored("ready"), { ...moveTo("approved"), approvedAt: new Date() }],
      [stored("ready"), { ...moveTo("approved"), preview: { title: "changed" } }],
      [stored("ready"), { ...moveTo("approved"), params: PARAMS.splitBow }],
      [stored("ready", { type: "splitBow" }), moveTo("approved")],
    ];
    for (const [before, change] of tries) {
      await seed("agentJobs/" + JOB, before);
      await assertFails(updateDoc(jobRef(owner()), change));
    }
  });

  it("agentJobs: a split can be marked done, chatSent only on a finished makeItem", async () => {
    await seed("agentJobs/" + JOB, stored("ready", { type: "splitBow" }));
    await assertSucceeds(updateDoc(jobRef(owner()), moveTo("done")));
    await assertFails(updateDoc(jobRef(owner()), { chatSent: true, updatedAt: serverTimestamp() }));
    await seed("agentJobs/" + JOB, stored("done"));
    await assertFails(updateDoc(jobRef(owner()), { chatSent: false, updatedAt: serverTimestamp() }));
    await assertSucceeds(updateDoc(jobRef(owner()), { chatSent: true, updatedAt: serverTimestamp() }));
    await assertFails(deleteDoc(jobRef(owner())));
  });

  it("agentJobs: the owner lists their own jobs", async () => {
    await assertSucceeds(getDocs(query(collection(owner(), "agentJobs"), where("ownerEmail", "==", SUPER_ADMIN))));
  });

  it("a publish that stopped midway can only be approved again, and a failed undo retried", async () => {
    await seed("agentJobs/" + JOB, stored("needs", { type: "checkAll", step: "publishing", sendStartedAt: new Date() }));
    await seed("agentReviews/" + JOB, review());
    await assertFails(updateDoc(jobRef(owner()), moveTo("cancelled")));
    await assertFails(updateDoc(jobRef(owner()), moveTo("waiting")));
    await assertSucceeds(updateDoc(jobRef(owner()), { ...moveTo("approved"), approvedReviewRev: 1 }));
    await seed("agentJobs/" + JOB, stored("needs", { type: "undoPublish", params: { jobId: DONE_CHECK } }));
    await assertSucceeds(updateDoc(jobRef(owner()), moveTo("waiting")));
  });

  it("agentReviews: edit only while ready with rev + 1, approve needs the current rev", async () => {
    const reviewRef = () => doc(owner(), "agentReviews", JOB);
    const edit = (rev) => ({ rows: [{ id: "a", score: 2 }], rev, updatedAt: serverTimestamp() });
    await seed("agentJobs/" + JOB, stored("ready", { type: "checkAll" }));
    await seed("agentReviews/" + JOB, review());
    await assertSucceeds(getDoc(reviewRef()));
    await assertFails(updateDoc(reviewRef(), edit(3)));
    await assertFails(updateDoc(reviewRef(), { ...edit(2), rows: [] }));
    await assertFails(updateDoc(reviewRef(), { ...edit(2), ownerEmail: TEACHER_A }));
    await assertFails(setDoc(doc(owner(), "agentReviews", "NewReview00000000000"), review()));
    await assertSucceeds(updateDoc(reviewRef(), edit(2)));
    await assertFails(updateDoc(jobRef(owner()), { ...moveTo("approved"), approvedReviewRev: 1 }));
    const db = owner();
    const batch = writeBatch(db);
    batch.update(doc(db, "agentReviews", JOB), edit(3));
    batch.update(jobRef(db), { ...moveTo("approved"), approvedReviewRev: 3 });
    await assertFails(batch.commit());
    await assertSucceeds(updateDoc(jobRef(owner()), { ...moveTo("approved"), approvedReviewRev: 2 }));
    await assertFails(updateDoc(reviewRef(), edit(3)));
  });

  it("agentReviews: delete only with a cancelled job, same batch allowed", async () => {
    await seed("agentJobs/" + JOB, stored("ready", { type: "checkAll" }));
    await seed("agentReviews/" + JOB, review());
    await assertFails(deleteDoc(doc(owner(), "agentReviews", JOB)));
    const db = owner();
    const batch = writeBatch(db);
    batch.update(jobRef(db), moveTo("cancelled"));
    batch.delete(doc(db, "agentReviews", JOB));
    await assertSucceeds(batch.commit());
  });

  it("agentStatus: the owner reads their own and cannot write it", async () => {
    await assertSucceeds(getDoc(doc(owner(), "agentStatus", SUPER_ADMIN)));
    await assertFails(getDoc(doc(owner(), "agentStatus", TEACHER_A)));
    await assertFails(setDoc(doc(owner(), "agentStatus", SUPER_ADMIN), { lastSeen: serverTimestamp() }));
  });
});
