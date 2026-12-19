// Example validity rule module for `aicontract check validity`.
// Replace the repository names and paths with your project's conventions.
export const checks = [
  {
    id: "EX01-fixed-date-exclusive",
    severity: "block",
    title: "Fixed date stores an exclusive end",
    question: "Does this path convert the last usable day to the next day?",
    run: ({ require }) => require(
      "api",
      "src/main/java/example/ExpiryPolicy.java",
      /plusDays\(1\)/,
      "fixed-date expiry must use an exclusive boundary",
    ),
  },
  {
    id: "EX02-rolling-no-extra-day",
    severity: "review",
    title: "Rolling validity does not add another day",
    question: "Is this rolling window intentionally followed by another +1 day?",
    run: ({ selected, lines, finding }) => {
      const file = "src/main/java/example/RollingPolicy.java";
      if (!selected("engine")) return [];
      return lines("engine", file, /plusDays\(\s*(?:days|months|n)\s*\)\s*\.plusDays\(\s*1\s*\)/)
        .filter((match) => !match.line.includes("validity-allow:"))
        .map((match) => finding("engine", file, match, "rolling window adds an exclusive-day increment"));
    },
  },
];
