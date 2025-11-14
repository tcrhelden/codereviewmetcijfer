import fs from "fs-extra";
import path from "path";
import openai from "./openaiClient.js";

function getLanguageByExt(ext) {
  const map = {
    ".js": "JavaScript",
    ".ts": "TypeScript",
    ".py": "Python",
    ".java": "Java",
    ".cpp": "C++",
    ".cs": "C#"
  };
  return map[ext] || "code";
}

export async function reviewAndFixFiles(filePaths, options = {}) {
  const results = [];
  for (const filePath of filePaths) {
    try {
      const code = await fs.readFile(filePath, "utf-8");
      const ext = path.extname(filePath);
      const language = getLanguageByExt(ext);

      // First prompt: ask for a structured review and a percent_good (0-100)
      const reviewPrompt =
        `Je bent een ervaren ${language} software engineer. Analyseer de volgende code en geef een gestructureerde code review. ` +
        "Antwoord uitsluitend met een JSON-object met de velden: { \"review\": \"...\", \"percent_good\": <0-100> } (geen extra tekst)." +
        "\n\nCode:\n\n" +
        code;

      const reviewResp = await openai.chat.completions.create({
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: reviewPrompt }],
        temperature: 0.2,
        max_tokens: 1200
      });

      const reviewText = String(reviewResp.choices?.[0]?.message?.content || "").trim();

      // try to extract JSON from the model response
      let reviewBody = reviewText;
      let percentGood = null;
      try {
        const jsonMatch = reviewText.match(/\{[\s\S]*\}/);
        if (jsonMatch) {
          const obj = JSON.parse(jsonMatch[0]);
          if (obj && typeof obj === "object") {
            if (typeof obj.review === "string") reviewBody = obj.review.trim();
            const pct = obj.percent_good ?? obj.percentGood ?? obj.percent;
            if (pct !== undefined && pct !== null) {
              const p = Number(pct);
              if (!Number.isNaN(p)) percentGood = Math.max(0, Math.min(100, p));
            }
          }
        }
      } catch (e) {
        // ignore parse errors and fall back to follow-up
      }

      // If percent not provided, ask a short follow-up that must return only a number
      if (percentGood === null) {
        try {
          const percentPrompt =
            `Je hebt hierboven een code review gemaakt voor een ${language} bestand. Geef nu alleen een percentage (0-100) dat aangeeft welk percentage van de code 'goed' is. Reageer met alleen het nummer, bijvoorbeeld: 72.5. Geef geen extra tekst.`;
          const percentResp = await openai.chat.completions.create({
            model: "gpt-4o-mini",
            messages: [{ role: "user", content: percentPrompt }, { role: "user", content: "Context review:\n" + reviewBody }],
            temperature: 0.0,
            max_tokens: 10
          });
          const percentText = String(percentResp.choices?.[0]?.message?.content || "").trim();
          const m = percentText.match(/([0-9]+(?:\.[0-9])?)/);
          if (m) {
            const p = Number(m[1]);
            if (!Number.isNaN(p)) percentGood = Math.max(0, Math.min(100, p));
          }
        } catch (e) {
          // ignore
        }
      }

      if (percentGood === null) percentGood = 50.0; // default fallback

      // Map percent (0-100) to grade 1.0-10.0 linearly and round to 1 decimal
      const grade = Math.round((1 + (percentGood / 100) * 9) * 10) / 10;

      // Optionally request a fixed/improved version of the code
      let fixedText = null;
      if (!options.noFix) {
        try {
          const fixPrompt =
            `Je bent een ervaren ${language} developer. Verbeter de volgende code volledig volgens best practices en behoud functionaliteit.` +
            "\n\nCode:\n\n" +
            code;
          const fixResp = await openai.chat.completions.create({
            model: "gpt-4o-mini",
            messages: [{ role: "user", content: fixPrompt }],
            temperature: 0.2,
            max_tokens: 1500
          });
          fixedText = String(fixResp.choices?.[0]?.message?.content || "").trim();

          // If the assistant returned a triple-backtick code block, extract inner content
          const codeBlockMatch = fixedText.match(/```[\s\S]*?```/);
          if (codeBlockMatch) {
            fixedText = codeBlockMatch[0].replace(/^```(?:.*\n)?/, "").replace(/```$/, "").trim();
          }
        } catch (e) {
          // ignore fix errors and continue
          fixedText = null;
        }
      }

      let fixedFilePath = null;
      if (fixedText) {
        const base = path.basename(filePath, path.extname(filePath));
        fixedFilePath = path.join("./reviews", base + "_fixed" + ext);
        await fs.writeFile(fixedFilePath, fixedText, "utf-8");
      }

      results.push({ file: filePath, review: reviewBody, percent: percentGood, grade, fixedFile: fixedFilePath });
    } catch (err) {
      results.push({ file: filePath, error: String(err?.message || err) });
    }
  }

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const reportPath = path.join("./reviews", `review-report-${timestamp}.json`);
  await fs.writeFile(reportPath, JSON.stringify(results, null, 2), "utf-8");
  return { results, reportPath };
}

