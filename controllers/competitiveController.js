import pool from '../config/db.js';
import model from '../config/aiConfig.js';
import { logAIUsage } from '../utils/aiTracker.js';
import axios from 'axios';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';

const s3Client = new S3Client({
    region: process.env.AWS_REGION || 'ap-south-2',
    ...(process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY
        ? {
              credentials: {
                  accessKeyId: process.env.AWS_ACCESS_KEY_ID,
                  secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY
              }
          }
        : {})
});

const extractAIText = (aiResult) => {
    if (typeof aiResult?.text === 'string') return aiResult.text;
    if (typeof aiResult?.text === 'function') return aiResult.text();
    if (typeof aiResult?.response?.text === 'function') return aiResult.response.text();
    if (typeof aiResult?.response?.text === 'string') return aiResult.response.text();
    return '';
};

const normalizeStorageUrl = (rawUrl) => {
    if (!rawUrl) return null;
    const trimmed = String(rawUrl).trim();
    if (trimmed.startsWith('s3://')) {
        const withoutProto = trimmed.slice(5);
        const slashIdx = withoutProto.indexOf('/');
        if (slashIdx === -1) return null;
        const bucket = withoutProto.slice(0, slashIdx);
        const key = withoutProto.slice(slashIdx + 1);
        const region = process.env.AWS_REGION || 'ap-south-2';
        return `https://${bucket}.s3.${region}.amazonaws.com/${key}`;
    }
    return trimmed;
};

async function fetchStorageBuffer(rawUrl) {
    const trimmed = String(rawUrl || '').trim();
    if (trimmed.startsWith('s3://')) {
        const withoutProto = trimmed.slice(5);
        const slashIdx = withoutProto.indexOf('/');
        if (slashIdx === -1) throw new Error(`Invalid S3 URI: ${trimmed}`);
        const Bucket = withoutProto.slice(0, slashIdx);
        const Key = withoutProto.slice(slashIdx + 1);
        const out = await s3Client.send(new GetObjectCommand({ Bucket, Key }));
        const bytes = await out.Body.transformToByteArray();
        return Buffer.from(bytes);
    }
    const res = await axios.get(normalizeStorageUrl(trimmed), {
        responseType: 'arraybuffer',
        timeout: 30000
    });
    return Buffer.from(res.data);
}

const parseAIJson = (rawText, pattern, label = 'competitive exam') => {
    const cleanedText = rawText.replace(/```json/gi, '').replace(/```/g, '').trim();
    const match = cleanedText.match(pattern);
    if (!match) {
        throw new Error(`Failed to parse ${label} into valid JSON.`);
    }
    const withoutTrailingCommas = match[0].replace(/,\s*([\]}])/g, '$1').trim();
    const sanitizeEscapes = (str) =>
        str.replace(/\\(?!["\\/bfnrtu]|u[0-9a-fA-F]{4})/g, '\\\\');

    try {
        return JSON.parse(withoutTrailingCommas);
    } catch (_) {
        return JSON.parse(sanitizeEscapes(withoutTrailingCommas));
    }
};

// ==========================================
// 🌍 EXAM BLUEPRINT CONFIGURATION DICTIONARY
// ==========================================
const examBlueprints = {
    "6": {
        "IIT": "Class 6 IIT Track: Focus on foundational algebra, logical reasoning, and basic physics mechanics. +4 Marks, -1 Negative Marking.",
        "NEET": "Class 6 NEET Track: Focus on introductory biology, life sciences, and basic chemistry. +4 Marks, -1 Negative Marking.",
        "CEAM": "Class 6 CEAM Programme: Standardized general competitive foundation. +4 Marks, -1 Negative Marking."
    },
    "7": {
        "IIT": "Class 7 IIT Track: Focus on quadratic equations, ratios, and conceptual physics. +4 Marks, -1 Negative Marking.",
        "NEET": "Class 7 NEET Track: Focus on detailed plant/animal biology and chemical properties. +4 Marks, -1 Negative Marking.",
        "CEAM": "Class 7 CEAM Programme: Intermediate competitive foundation."
    },
    "8": {
        "IIT": "Class 8 IIT Track: Rigorous problem-solving in Math (relations, equations) and Physics (force/energy). +4 Marks, -1 Negative Marking.",
        "NEET": "Class 8 NEET Track: In-depth Biology and introductory organic Chemistry. +4 Marks, -1 Negative Marking.",
        "CEAM": "Class 8 CEAM Programme: Advanced middle-school competitive foundation."
    },
    "9": {
        "IIT": "Class 9 Cream Specialized IIT Track: Heavy execution testing in JEE models (coordinate geometry, advanced physics). +4 Marks, -1 Negative Marking.",
        "NEET": "Class 9 Cream Specialized NEET Track: Advanced pre-medical foundation (meristems, taxonomy). +4 Marks, -1 Negative Marking.",
        "CEAM": "Class 9 CEAM Programme: State-level talent search prep."
    }
};

async function getCompetitiveBlueprint(examTarget, classNumStr, subject) {
    const normTarget = String(examTarget || 'IIT').toUpperCase().trim();
    const classNum = parseInt(classNumStr, 10) || 8;

    try {
        const dbRes = await pool.query(
            `SELECT blueprint_text, pattern_json
             FROM sgs_exam_patterns
             WHERE UPPER(exam_type) ILIKE $1
               AND (LOWER(subject) ILIKE $2 OR subject = 'default')
               AND (class_level ILIKE $3 OR class_level = 'default')
             LIMIT 1`,
            [`%${normTarget}%`, `%${subject}%`, `%${classNum}%`]
        );
        if (dbRes.rows.length > 0) {
            const row = dbRes.rows[0];
            return row.blueprint_text || JSON.stringify(row.pattern_json);
        }
    } catch (_) {
        // Table does not exist in sgs_prod; fall back to dictionary/track rules
    }

    const trackKey = normTarget.includes('NEET') ? 'NEET' : normTarget.includes('CEAM') ? 'CEAM' : 'IIT';
    if (examBlueprints[String(classNum)]?.[trackKey]) {
        return examBlueprints[String(classNum)][trackKey];
    }
    if (classNum >= 1 && classNum <= 5) {
        return "Spark Junior Track: +2 Marks, NO Negative Marking.";
    }
    if (classNum >= 9 && classNum <= 10) {
        return `Cream Specialized ${trackKey} Track: Heavy execution testing. +4 Marks, -1 Negative Marking.`;
    }
    if (classNum >= 11 && classNum <= 12) {
        return "Target Elite Track: Strict national patterns (+4/-1).";
    }
    return "Standard Competitive Track: +4 Marks, -1 Negative Marking.";
}

// ==========================================
// 13. COMPETITIVE EXAM PREP MODULE (Class & Topic Constrained)
// ==========================================
export const generateCompetitiveContent = async (req, res) => {
    const {
        examTarget,
        subject,
        topic = '',
        chapterId,
        chapterIds,
        taughtTopics = [],
        classLevel,
        contentType,
        userInfo,
        totalMarks,
        questionCount: reqQuestionCount,
        marksEach: reqMarksEach,
        examDifficulty = 'Medium',
        difficulty,
        scheduledStartTime,
        scheduledEndTime
    } = req.body || {};

    if (!examTarget || !subject || !contentType || !classLevel) {
        return res.status(400).json({
            error: "Exam target, subject, class level, and content type are required."
        });
    }

    const effectiveDifficulty = examDifficulty || difficulty || 'Medium';
    const validDifficulties = ['Foundational', 'Core', 'Advanced', 'Easy', 'Medium', 'Hard'];
    const validatedDifficulty = validDifficulties.includes(effectiveDifficulty) ? effectiveDifficulty : 'Medium';

    let questionCount = 0;
    let marksEach = 1;
    let computedTotalMarks = Number(totalMarks) || 0;

    if (contentType !== "PrepMaterial") {
        const hasQuestionCount = reqQuestionCount !== undefined && reqQuestionCount !== null && String(reqQuestionCount).trim() !== '';
        const rawCount = hasQuestionCount ? Number(reqQuestionCount) : Number(totalMarks);

        if (!Number.isInteger(rawCount) || rawCount < 1 || rawCount > 100) {
            return res.status(400).json({
                error: "questionCount (or totalMarks when questionCount is omitted) must be an integer between 1 and 100."
            });
        }

        questionCount = rawCount;
        const hasMarksEach = reqMarksEach !== undefined && reqMarksEach !== null && String(reqMarksEach).trim() !== '';
        if (hasMarksEach) {
            const parsedEach = Number(reqMarksEach);
            if (!Number.isFinite(parsedEach) || parsedEach <= 0) {
                return res.status(400).json({ error: "marksEach must be a positive number." });
            }
            marksEach = Math.round(parsedEach * 100) / 100;
            computedTotalMarks = Math.round(questionCount * marksEach * 100) / 100;
        } else if (Number.isFinite(Number(totalMarks)) && Number(totalMarks) > 0) {
            computedTotalMarks = Math.round(Number(totalMarks) * 100) / 100;
            marksEach = Math.round((computedTotalMarks / questionCount) * 100) / 100;
        } else {
            computedTotalMarks = questionCount;
            marksEach = 1;
        }
    }

    try {
        const classNumStr = String(classLevel).replace(/\D/g, '') || "8";
        const classNum = parseInt(classNumStr, 10) || 8;
        const trackInfo = await getCompetitiveBlueprint(examTarget, classNumStr, subject);

        let rawChapterList = [];
        if (Array.isArray(chapterIds) && chapterIds.length > 0) rawChapterList = chapterIds;
        else if (chapterId !== undefined && chapterId !== null && String(chapterId).trim() !== '') rawChapterList = [chapterId];

        const parsedChapterIds = rawChapterList
            .map(id => (typeof id === 'object' ? (id.chapter_id || id.id || id.value) : id))
            .map(id => parseInt(String(id).trim(), 10))
            .filter(id => !isNaN(id) && id > 0);

        const aiParts = [];
        let chapterContextBlock = "";
        const chapterNames = [];

        if (parsedChapterIds.length > 0) {
            const dbRes = await pool.query(`
                SELECT
                    c.*,
                    m.file_url,
                    m.file_name,
                    m.is_textbook
                FROM sgs_chapter_content c
                LEFT JOIN LATERAL (
                    SELECT m2.file_url, m2.file_name, m2.is_textbook, m2.file_id
                    FROM sgs_file_storage_metadata m2
                    WHERE (
                        CAST(c.chapter_id AS TEXT) = CAST(m2.entity_id AS TEXT)
                        OR CAST(c.content_format AS TEXT) = CAST(m2.file_id AS TEXT)
                    )
                      AND COALESCE(m2.entity_type, 'CHAPTER_STUDY_MATERIAL') = 'CHAPTER_STUDY_MATERIAL'
                      AND COALESCE(m2.record_status, 'Active') = 'Active'
                      AND (COALESCE(m2.is_textbook, false) = true OR COALESCE(m2.file_name, '') ILIKE '%.pdf')
                    ORDER BY COALESCE(m2.is_textbook, false) DESC, m2.file_id DESC
                    LIMIT 1
                ) m ON TRUE
                WHERE c.chapter_id = ANY($1::int[])
                ORDER BY c.chapter_id ASC
            `, [parsedChapterIds]);

            for (const ch of dbRes.rows) {
                const chName = (ch.chapter_name || ch.content_title || `Chapter ${ch.chapter_id}`).trim();
                chapterNames.push(chName);
                const textContent = String(ch.full_text_content || ch.text_column || '').trim();
                const rawFileUrl = ch.file_url && String(ch.file_url).trim() !== '' ? String(ch.file_url).trim() : '';
                const isPdfCandidate = Boolean(rawFileUrl) && (
                    Boolean(ch.is_textbook) ||
                    String(ch.file_name || '').toLowerCase().endsWith('.pdf') ||
                    String(rawFileUrl).toLowerCase().includes('.pdf')
                );

                let pdfLoaded = false;
                if (isPdfCandidate) {
                    try {
                        const pdfBuffer = await fetchStorageBuffer(rawFileUrl);
                        if (pdfBuffer && pdfBuffer.subarray(0, 4).toString('utf8') === '%PDF') {
                            aiParts.push({
                                inlineData: {
                                    data: pdfBuffer.toString('base64'),
                                    mimeType: "application/pdf"
                                }
                            });
                            chapterContextBlock += `\n--- CHAPTER: "${chName}" (Refer to attached PDF) ---\n`;
                            pdfLoaded = true;
                        }
                    } catch (pdfErr) {
                        console.warn(`⚠️ Competitive PDF skipped for chapter ${ch.chapter_id}, falling back to text:`, pdfErr.message);
                    }
                }

                if (!pdfLoaded && textContent) {
                    chapterContextBlock += `\n--- CHAPTER: "${chName}" ---\n"""\n${textContent.slice(0, 25000)}\n"""\n`;
                }
            }
        }

        const effectiveTopic = String(topic || '').trim() || (chapterNames.length > 0 ? chapterNames.join(', ') : subject);

        const topicInstruction = Array.isArray(taughtTopics) && taughtTopics.length > 0
            ? `CRITICAL: You MUST ONLY generate content/questions from the following taught topics: ${taughtTopics.join(', ')}. DO NOT include concepts from any other part of the syllabus.`
            : `Generate content/questions covering the standard syllabus for "${effectiveTopic}".`;

        const solutionGuidance = questionCount >= 45
            ? `Concise 1-2 line solution using ONLY Class ${classLevel} logic.`
            : `Step-by-step explanation using ONLY Class ${classLevel} logic.`;

        const classGuardrail = `
🚨 CRITICAL AGE, SYLLABUS & BLUEPRINT CONSTRAINT 🚨
Target Exam: ${examTarget}
Student Class: ${classLevel} (Approx age: ${classNum + 5} years old)
Institutional Track Guidelines: ${trackInfo}
${chapterContextBlock}

INSTRUCTIONS:
1. ${topicInstruction}
2. You MUST ONLY use concepts strictly appropriate for a Class ${classLevel} syllabus, adhering to the SGS Eduhunt micro-schedules.
3. Difficulty Level: ${validatedDifficulty}.
4. Frame every question directly without phrases like "According to the textbook" or "Based on the provided text".
`;

        let prompt = "";
        let isJsonExpected = false;

        if (contentType === "PrepMaterial") {
            prompt = `
You are an expert ${examTarget} faculty. Generate preparation material for Class ${classLevel}, Subject: ${subject}, Topic: "${effectiveTopic}".
${classGuardrail}
Provide:
1. Key Concepts
2. Important definitions
3. Common pitfalls
`;
        } else {
            isJsonExpected = true;
            prompt = `
You are an expert ${examTarget} paper setter.
Generate EXACTLY ${questionCount} multiple-choice questions for ${subject} on "${effectiveTopic}". Each question is worth ${marksEach} mark(s) for a total of ${computedTotalMarks} marks.

${classGuardrail}

🚨 Return ONLY valid JSON matching this exact structure. Do NOT use markdown code blocks (\`\`\`json). Avoid unescaped backslashes inside strings.
{
  "exam": "${examTarget}",
  "subject": "${subject}",
  "topic": "${effectiveTopic}",
  "classLevel": "${classLevel}",
  "difficulty": "${validatedDifficulty}",
  "questionCount": ${questionCount},
  "marksEach": ${marksEach},
  "totalMarks": ${computedTotalMarks},
  "questions": [
    {
      "questionNumber": 1,
      "questionText": "...",
      "options": ["...", "...", "...", "..."],
      "correctAnswer": "Exact text of the correct option",
      "marks": ${marksEach},
      "difficulty": "${validatedDifficulty}",
      "detailedSolution": "${solutionGuidance}"
    }
  ]
}
`;
        }

        aiParts.unshift({ text: prompt });
        const aiInput = aiParts.length === 1 && aiParts[0].text ? aiParts[0].text : aiParts;
        const aiResult = await model.generateContent(aiInput);
        const rawText = extractAIText(aiResult);

        await logAIUsage(
            userInfo,
            "Competitive Prep Module",
            `Generate Standardized ${contentType}`,
            aiResult.usageMetadata || aiResult.response?.usageMetadata
        );

        if (isJsonExpected) {
            const examData = parseAIJson(rawText, /\{[\s\S]*\}/, 'competitive exam');
            const rawQuestions = Array.isArray(examData.questions) ? examData.questions : [];
            const normalizedQuestions = rawQuestions.map((q, idx) => {
                const qText = String(q.questionText || q.question || q.text || `Question ${idx + 1}`).trim();
                const ans = q.correctAnswer || q.answer || "";
                return {
                    id: q.id || idx + 1,
                    section: q.section || `${examTarget} - ${subject}`,
                    chapter: q.chapter || chapterNames[idx % (chapterNames.length || 1)] || effectiveTopic,
                    questionNumber: q.questionNumber || idx + 1,
                    question: qText,
                    questionText: qText,
                    text: qText,
                    type: "MCQ",
                    options: Array.isArray(q.options) && q.options.length > 0
                        ? q.options
                        : ["Option A", "Option B", "Option C", "Option D"],
                    correctAnswer: ans,
                    answer: q.detailedSolution ? `${ans} — ${q.detailedSolution}` : ans,
                    marks: Number.isFinite(Number(q.marks)) ? Number(q.marks) : marksEach,
                    difficulty: q.difficulty || validatedDifficulty,
                    detailedSolution: q.detailedSolution || "",
                    isGenerated: true,
                    status: "generated"
                };
            });

            return res.json({
                status: "success",
                message: "Preview generated successfully.",
                scheduleData: {
                    startTime: scheduledStartTime || "Not set",
                    endTime: scheduledEndTime || "Not set"
                },
                questions: normalizedQuestions,
                previewData: {
                    ...examData,
                    questionCount,
                    marksEach,
                    totalMarks: computedTotalMarks,
                    questions: normalizedQuestions
                }
            });
        } else {
            return res.json({ prepMaterial: rawText });
        }
    } catch (err) {
        console.error("🚨 COMPETITIVE EXAM CRASH:", err);
        res.status(500).json({ error: "Failed to generate competitive content.", details: err.message });
    }
};