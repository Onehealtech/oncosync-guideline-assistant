// Known clinical terms. Only these words from a question can reach the embedding provider, so a
// patient name said by mistake cannot. The clinical lead extends this list from real use.
const TERMS = ['radiotherapy', 'radiation', 'chemotherapy', 'endocrine therapy', 'surgery', 'mastectomy', 'lumpectomy',
  'sentinel node', 'axillary', 'neoadjuvant', 'adjuvant', 'preoperative', 'imaging', 'mammogram', 'MRI', 'PET', 'genetic counseling',
  'cardiac', 'echocardiogram', 'biopsy', 'surveillance', 'follow-up', 'menopausal', 'recurrence', 'metastatic', 'HER2', 'triple negative'];
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const extractTerms = (question: string): string[] =>
  TERMS.filter(t => new RegExp(`(?<![\\w-])${escape(t)}(?![\\w-])`, 'i').test(question)).slice(0, 6);
