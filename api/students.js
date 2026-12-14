import { createClient } from '@supabase/supabase-js';
import { isSchoolAdmin, homeroomClass, studentClass } from '../src/lib/staffAccess.js';
import { defaultStudentComparator } from '../src/lib/studentFields.js';
import { authenticateApiRequest } from './_lib/line_auth.js';

const supabase = createClient(
  process.env.VITE_SUPABASE_URL || 'https://kxedexdzlnyqkeemepyu.supabase.co',
  process.env.SUPABASE_SERVICE_ROLE_KEY || 'MISSING_SERVICE_ROLE_KEY'
);

export default async function handler(req, res) {
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY) {
    return res.status(500).json({ error: '伺服器未設定機密金鑰 (SERVICE_ROLE_KEY)' });
  }

  try {
    if (req.method === 'GET') {
      const auth = await authenticateApiRequest(req);
      if (!auth.valid) return res.status(401).json({ error: auth.error });
      const line_uid = auth.uid;

      // 1. 驗證權限
      const { data: staffData } = await supabase.from('staff').select('*').eq('line_uid', line_uid).single();
      if (!staffData) return res.status(403).json({ error: 'Forbidden' });

      const canViewAll = isSchoolAdmin(staffData);
      const assignedClass = homeroomClass(staffData);
      if (!canViewAll && !assignedClass) return res.status(403).json({ error: '此帳號沒有學生名冊權限，或尚未設定導師班級。' });
      let query = supabase.from('students').select('*').order('grade', { ascending: true }).order('class_name', { ascending: true });
      
      const { data, error } = await query;
      if (error) throw error;

      // 預設排序：班級升冪（甲班在上：一甲~六甲；乙班在下：一乙~六乙），第二排序為座號升冪
      const allowedStudents = canViewAll ? data : data.filter(student => studentClass(student) === assignedClass);
      const sortedData = allowedStudents.sort(defaultStudentComparator);
      return res.status(200).json(sortedData);
    } 
    
    if (req.method === 'POST') {
      const auth = await authenticateApiRequest(req);
      if (!auth.valid) {
        return res.status(401).json({ error: auth.error });
      }
      const activeUid = auth.uid;

      const { studentsData } = req.body || {};
      if (!studentsData || !Array.isArray(studentsData)) {
        return res.status(400).json({ error: 'Missing parameters or invalid data' });
      }

      // 1. 嚴格驗證是否為行政管理權限人員
      const { data: staffData } = await supabase
        .from('staff')
        .select('*')
        .eq('line_uid', activeUid)
        .maybeSingle();

      if (!staffData || !isSchoolAdmin(staffData)) {
        return res.status(403).json({ error: 'Forbidden: 權限不足，僅限行政與系統管理人員管理學生名冊' });
      }

      // 2. 選擇性更新
      const studentIds = studentsData.map(s => s.student_id);
      const { data: existingStudents } = await supabase
        .from('students')
        .select('student_id, grade, class_name, seat_number, enroll_type, details')
        .in('student_id', studentIds);
      
      const existingMap = {};
      if (existingStudents) {
        existingStudents.forEach(s => {
          existingMap[s.student_id] = s;
        });
      }

      const finalData = studentsData.map(s => {
        const old = existingMap[s.student_id] || {};
        const oldDetails = old.details || {};
        const mergedDetails = { ...oldDetails, ...s.details }; 
        return {
          ...s,
          grade: s.grade || old.grade || '',
          class_name: s.class_name || old.class_name || '',
          seat_number: (s.seat_number !== null && s.seat_number !== undefined) ? s.seat_number : (old.seat_number ?? null),
          enroll_type: s.enroll_type || s.enrollment_type || old.enroll_type || '在',
          details: mergedDetails
        };
      });

      // 3. 寫入學生資料
      const { error } = await supabase.from('students').upsert(finalData, { onConflict: 'student_id' });
      if (error) throw error;
      
      // 4. 寫入 Audit Log
      await supabase.from('audit_logs').insert({
        actor_uid: activeUid,
        actor_role: staffData.title || 'admin',
        action: 'IMPORT_STUDENTS',
        target_table: 'students',
        details: { count: studentsData.length, timestamp: new Date().toISOString() }
      });

      return res.status(200).json({ success: true, count: studentsData.length });
    }

    return res.status(405).send('Method Not Allowed');
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
