const indiaDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' });
export const todayInIndia = () => indiaDate.format(new Date());

export function validSource(value) {
    if (!/^https:\/\/[^/\\\s]+(?:[/?#]|$)/i.test(value)) return false;
    try {
        const url = new URL(value);
        return !url.username && !url.password && url.hostname.includes('.');
    } catch {
        return false;
    }
}

export function hasPlaceholderValue(value) {
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (/(?:\btest\b[\s,;:/|-]*){4}/i.test(trimmed)) return true;
        try {
            const parsed = JSON.parse(trimmed);
            if (parsed && typeof parsed === 'object') return hasPlaceholderValue(parsed);
        } catch (_) {}
        return false;
    }
    if (Array.isArray(value)) {
        const testItems = value.filter(v => typeof v === 'string' && /^\s*test\s*$/i.test(v));
        if (testItems.length >= 4) return true;
        return value.some(hasPlaceholderValue);
    }
    if (value && typeof value === 'object') {
        return Object.values(value).some(hasPlaceholderValue);
    }
    return false;
}

const hasContent = value => {
    if (typeof value === 'string') {
        const text = value.trim();
        return Boolean(text) && !['{}', '[]', 'null'].includes(text);
    }
    if (Array.isArray(value)) return value.some(hasContent);
    if (value && typeof value === 'object') return Object.values(value).some(hasContent);
    return typeof value === 'number';
};

// An exam page is worth indexing once it answers the main questions: how the paper
// works, what to study, and either the dates or how to apply.
export const examNeedsContent = exam => hasPlaceholderValue(exam) || !hasContent(exam.syllabus) ||
    !hasContent(exam.exam_pattern) || !(hasContent(exam.important_dates) || hasContent(exam.application_form));
