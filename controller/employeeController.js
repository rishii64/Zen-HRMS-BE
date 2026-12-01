const { User, Employee, Attendance, Resignation, Department, JobGrade, Designation } = require("../config/db");
const { Op } = require("sequelize");
const { sequelize } = require("../config/db");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { sendCredentialsEmail } = require("../utils/mailer");

const resolveTargetEmpId = (req, empId) => {
  if (!empId || empId.toLowerCase().trim() === "me") {
    if (req.user && req.user.employee_id) return req.user.employee_id;
    const authHeader = req.headers.authorization;
    const token = (authHeader && authHeader.startsWith("Bearer ")) 
      ? authHeader.split(" ")[1] 
      : (req.cookies && req.cookies.token);
    if (token) {
      try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET || "superSecretKey");
        if (decoded && decoded.employee_id) return decoded.employee_id;
      } catch (_) {}
    }
  }
  return empId;
};

const getGlobalEsiThreshold = async () => {
  try {
    const [rows] = await sequelize.query("SELECT value FROM system_settings WHERE key = 'global_esi_threshold' LIMIT 1");
    if (rows && rows.length > 0 && rows[0].value) {
      return parseFloat(rows[0].value) || 21000;
    }
  } catch (e) {}
  return 21000;
};

const resolveHighestQualification = (explicitQual, educationData) => {
  if (explicitQual && String(explicitQual).trim() && String(explicitQual).trim() !== "N/A" && String(explicitQual).trim() !== "Not Specified") {
    return String(explicitQual).trim();
  }
  if (!educationData) return "Not Specified";
  let list = [];
  if (Array.isArray(educationData)) {
    list = educationData;
  } else if (typeof educationData === "string") {
    try {
      const parsed = JSON.parse(educationData);
      if (Array.isArray(parsed)) list = parsed;
      else if (typeof parsed === "string" && parsed.trim() && parsed.trim() !== "[]") return parsed.trim();
    } catch {
      if (educationData.trim() && educationData.trim() !== "[]") return educationData.trim();
    }
  }
  if (!list || list.length === 0) return "Not Specified";

  const getTierWeight = (deg) => {
    const d = String(deg || "").toLowerCase();
    if (/ph\.?d|doctorate|post-doc|fellowship/i.test(d)) return 70;
    if (/m\.?tech|m\.?e\b|m\.?s\b|mba|mca|m\.?sc|m\.?com|m\.?a\b|llm|md\b|ms\b|master|post graduate/i.test(d)) return 60;
    if (/b\.?tech|b\.?e\b|b\.?s\b|bca|bba|b\.?sc|b\.?com|b\.?a\b|llb|mbbs|bds|b\.?pharm|bachelor|graduate/i.test(d)) return 50;
    if (/pg diploma|pgdm|post graduate diploma/i.test(d)) return 45;
    if (/diploma|polytechnic/i.test(d)) return 30;
    if (/12th|hsc|higher secondary|intermediate|senior secondary/i.test(d)) return 20;
    if (/10th|ssc|matriculation|secondary/i.test(d)) return 10;
    return 35;
  };

  let highest = null;
  let maxWeight = -1;
  for (const item of list) {
    const deg = item.degree || item.qualification || item.course || "";
    if (!deg) continue;
    const weight = getTierWeight(deg);
    if (weight > maxWeight) {
      maxWeight = weight;
      highest = deg;
    }
  }
  return highest || list[list.length - 1]?.degree || "Not Specified";
};

const EmployeeController = {
  // GET /api/auth/employees
  async getAllEmployees(req, res) {
    try {
      let users;
      try {
        users = await User.findAll({
          include: [
            {
              model: JobGrade,
              as: "gradeProfile",
              attributes: ["id", "grade_code", "grade_name", "rank_level", "min_salary", "max_salary", "notice_period_days"],
              required: false,
            },
            {
              model: Designation,
              as: "designationProfile",
              attributes: ["id", "title", "code", "is_hod_role", "is_tl_role", "job_family"],
              required: false,
            },
            {
              model: Department,
              as: "departmentProfile",
              attributes: ["id", "dept_code", "dept_name", "hod_employee_id"],
              required: false,
            }
          ],
          order: [["id", "ASC"]]
        });
      } catch (queryErr) {
        // Fallback query if recently added columns (e.g. is_tl_role) are not yet migrated on remote DB
        console.warn("User.findAll with full associations fallback note:", queryErr.message);
        try {
          users = await User.findAll({
            include: [
              {
                model: JobGrade,
                as: "gradeProfile",
                attributes: ["id", "grade_code", "grade_name", "rank_level", "min_salary", "max_salary", "notice_period_days"],
                required: false,
              },
              {
                model: Designation,
                as: "designationProfile",
                attributes: ["id", "title", "code", "is_hod_role", "job_family"],
                required: false,
              },
              {
                model: Department,
                as: "departmentProfile",
                attributes: ["id", "dept_code", "dept_name"],
                required: false,
              }
            ],
            order: [["id", "ASC"]]
          });
        } catch (fbErr) {
          console.warn("User.findAll minimal fallback note:", fbErr.message);
          users = await User.findAll({ order: [["id", "ASC"]] });
        }
      }

      const toCleanStr = (val) => (val != null ? String(val).toLowerCase().trim() : "");

      const userByCode = {};
      const userByName = {};
      (users || []).forEach((u) => {
        const empCode = toCleanStr(u.employee_id);
        const empName = toCleanStr(u.name);
        if (empCode) userByCode[empCode] = u;
        if (empName) userByName[empName] = u;
      });

      const employees = (users || []).map((user) => {
        let mgrId = user.reporting_manager_id || null;
        let mgrName = user.reporting_manager || null;

        const cleanMgrId = toCleanStr(mgrId);
        const cleanMgrName = toCleanStr(mgrName);

        if (cleanMgrId && userByCode[cleanMgrId]) {
          mgrName = userByCode[cleanMgrId].name;
        } else if (cleanMgrName && cleanMgrName !== "n/a" && cleanMgrName !== "none") {
          const m = userByName[cleanMgrName];
          if (m) mgrId = m.employee_id;
        }

        let hodId = user.hod_id || null;
        let hodName = user.hod_name || null;

        const cleanHodId = toCleanStr(hodId);
        const cleanHodName = toCleanStr(hodName);

        if (cleanHodId && userByCode[cleanHodId]) {
          hodName = userByCode[cleanHodId].name;
        } else if (cleanHodName && cleanHodName !== "n/a" && cleanHodName !== "none") {
          const m = userByName[cleanHodName];
          if (m) hodId = m.employee_id;
        }

        if (!hodId && user.departmentProfile?.hod_employee_id) {
          hodId = user.departmentProfile.hod_employee_id;
          const cleanDeptHodId = toCleanStr(hodId);
          hodName = user.departmentProfile.hod_name || (cleanDeptHodId && userByCode[cleanDeptHodId]?.name) || "Department Head";
        }

        let tlId = user.team_lead_id || null;
        let tlName = user.team_lead_name || null;

        const cleanTlId = toCleanStr(tlId);
        const cleanTlName = toCleanStr(tlName);

        if (cleanTlId && userByCode[cleanTlId]) {
          tlName = userByCode[cleanTlId].name;
        } else if (cleanTlName && cleanTlName !== "n/a" && cleanTlName !== "none") {
          const m = userByName[cleanTlName];
          if (m) tlId = m.employee_id;
        }

        let parsedFacilities = null;
        if (user.facilities) {
          if (typeof user.facilities === "object") {
            parsedFacilities = user.facilities;
          } else if (typeof user.facilities === "string") {
            try {
              parsedFacilities = JSON.parse(user.facilities);
            } catch {
              parsedFacilities = null;
            }
          }
        }

        return {
          id: user.id,
          name: user.name,
          email: user.email,
          work_email: user.work_email || user.email,
          personal_email: user.personal_email || "",
          employee_id: user.employee_id,
          employee_code: user.employee_id,
          job_role: (user.role && String(user.role).toLowerCase() === "employees") ? "employee" : user.role,
          role: (user.role && String(user.role).toLowerCase() === "employees") ? "employee" : user.role,
          status: user.status || (user.is_active ? "Active" : "Inactive"),
          current_salary: user.current_salary,
          dept: user.dept,
          designation: user.designation,
          department_id: user.department_id,
          designation_id: user.designation_id,
          grade_id: user.grade_id,
          reporting_manager_id: mgrId,
          grade: user.gradeProfile ? {
            id: user.gradeProfile.id,
            grade_code: user.gradeProfile.grade_code,
            grade_name: user.gradeProfile.grade_name,
            rank_level: user.gradeProfile.rank_level,
            min_salary: user.gradeProfile.min_salary,
            max_salary: user.gradeProfile.max_salary,
            notice_period_days: user.gradeProfile.notice_period_days,
          } : null,
          is_hod: (user.designationProfile && user.designationProfile.is_hod_role) || (user.gradeProfile && user.gradeProfile.rank_level >= 6),
          group_name: user.group_name || "TATA Company",
          company_name: user.company_name || "TATA Steel",
          work_location: user.work_location || "Kolkata",
          joining_date: user.joining_date,
          reporting_manager: mgrName || "N/A",
          team_lead_id: tlId,
          team_lead_name: tlName || "N/A",
          is_team_lead: !((user.designationProfile && user.designationProfile.is_hod_role) || (user.gradeProfile && user.gradeProfile.rank_level >= 8)) && !!(
            (user.designationProfile && user.designationProfile.is_tl_role) ||
            (user.gradeProfile && user.gradeProfile.rank_level === 4) ||
            /team lead|tech lead|team leader|\btl\b/i.test(user.designation || "")
          ),
          hod_id: hodId,
          hod_name: hodName || "N/A",
          phone_no: user.phone_no,
          kpi: user.kpi,
          tabs_enabled: user.tabs_enabled,
          enabled_tabs: user.enabled_tabs,
          document_status: user.document_status || "Not Uploaded",
          pan_no: user.pan_no || "",
          aadhaar_no: user.aadhaar_no || "",
          driving_license: user.driving_license || "",
          doc_resume: user.doc_resume,
          doc_id: user.doc_id,
          doc_cert: user.doc_cert,
          doc_pan: user.doc_pan,
          doc_aadhaar: user.doc_aadhaar,
          doc_payslips: user.doc_payslips,
          doc_exp_cert: user.doc_exp_cert,
          doc_last_company: user.doc_last_company,
          uploaded_documents: user.uploaded_documents,
          last_company_details: user.last_company_details,
          profile_photo: user.profile_photo,
          profile_pic: user.profile_photo,
          employment_type: user.employment_type || "Permanent",
          highest_qualification: resolveHighestQualification(user.highest_qualification, user.education),
          education: user.education,
          salary_structure: user.salary_structure,
          facilities: parsedFacilities,
          esi_threshold: user.esi_threshold
        };
      });

      return res.json({ success: true, data: employees });
    } catch (err) {
      console.error("Get all employees error:", err.message, err.stack);
      return res.status(500).json({ success: false, error: err.message || "Failed to fetch employees" });
    }
  },

  // POST /api/auth/employees/add
  async addEmployee(req, res) {
    try {
      const {
        employee_code,
        name,
        email,
        work_email,
        personal_email,
        pan_no,
        aadhaar_no,
        request_documents,
        document_status,
        password,
        job_role,
        status,
        current_salary,
        dept,
        designation,
        group_name,
        company_name,
        work_location,
        joining_date,
        reporting_manager,
        phone_no,
        kpi,
        tabs_enabled,
        enabled_tabs
      } = req.body;

      const primaryEmail = (work_email || email || "").toLowerCase().trim();
      const normalizedPersonalEmail = personal_email ? personal_email.toLowerCase().trim() : null;
      const normalizedWorkEmail = primaryEmail;
      const normalizedEmployeeCode = employee_code ? employee_code.trim() : "";
      const normalizedPanNo = pan_no ? pan_no.toUpperCase().trim() : null;
      const normalizedAadhaarNo = aadhaar_no ? aadhaar_no.trim() : null;
      const docStatus = document_status || (request_documents ? "Pending Upload" : "Not Uploaded");

      if (!normalizedEmployeeCode || !name || !primaryEmail || !dept || !designation || !current_salary || !joining_date || !reporting_manager || !phone_no) {
        return res.status(400).json({ error: "All required fields must be filled (including Work Email)" });
      }

      // Check if employee code or email already exists
      const existingUserByCode = await User.findOne({
        where: sequelize.where(
          sequelize.fn("LOWER", sequelize.col("employee_id")),
          normalizedEmployeeCode.toLowerCase()
        )
      });
      if (existingUserByCode) {
        return res.status(400).json({ error: "Employee ID is already registered" });
      }

      const existingUserByEmail = await User.findOne({
        where: sequelize.where(
          sequelize.fn("LOWER", sequelize.col("email")),
          primaryEmail
        )
      });
      if (existingUserByEmail) {
        return res.status(400).json({ error: "Work email is already registered" });
      }

      const defaultPassword = password || "User@123";
      const passwordHash = await bcrypt.hash(defaultPassword, 10);

      // Convert array to comma-separated string if it is an array
      let tabsString = "";
      if (Array.isArray(enabled_tabs)) {
        tabsString = enabled_tabs.join(",");
      } else if (typeof enabled_tabs === "string") {
        tabsString = enabled_tabs;
      }

      // Auto-resolve Department, Designation, and Grade IDs
      let resolvedDeptId = req.body.department_id ? parseInt(req.body.department_id, 10) : null;
      let resolvedDesigId = req.body.designation_id ? parseInt(req.body.designation_id, 10) : null;
      let resolvedGradeId = req.body.grade_id ? parseInt(req.body.grade_id, 10) : null;
      let reportingManagerId = req.body.reporting_manager_id ? String(req.body.reporting_manager_id).trim() : null;
      let reportingManagerName = reporting_manager ? reporting_manager.trim() : null;
      let hodId = req.body.hod_id ? String(req.body.hod_id).trim() : null;
      let hodName = req.body.hod_name ? String(req.body.hod_name).trim() : null;
      let teamLeadId = req.body.team_lead_id ? String(req.body.team_lead_id).trim() : null;
      let teamLeadName = req.body.team_lead_name ? String(req.body.team_lead_name).trim() : null;

      // Circular check: cannot report to self
      if (reportingManagerId && reportingManagerId.toLowerCase() === normalizedEmployeeCode.toLowerCase()) {
        return res.status(400).json({ error: "An employee cannot report to themselves." });
      }

      // If reportingManagerId is provided, resolve the manager's name
      if (reportingManagerId) {
        try {
          const mgrUser = await User.findOne({
            where: sequelize.where(
              sequelize.fn("LOWER", sequelize.col("employee_id")),
              reportingManagerId.toLowerCase()
            )
          });
          if (mgrUser) {
            reportingManagerName = mgrUser.name;
          } else {
            const mgrEmp = await Employee.findOne({
              where: sequelize.where(
                sequelize.fn("LOWER", sequelize.col("employee_id")),
                reportingManagerId.toLowerCase()
              )
            });
            if (mgrEmp) {
              reportingManagerName = `${mgrEmp.first_name || ""} ${mgrEmp.last_name || ""}`.trim() || mgrEmp.name;
            }
          }
        } catch (_) {}
      } else if (reportingManagerName && reportingManagerName !== "N/A" && reportingManagerName !== "None") {
        // If only reporting_manager name is provided, look up their employee_id
        try {
          const mgrUser = await User.findOne({
            where: {
              name: { [Op.iLike]: reportingManagerName.trim() }
            }
          });
          if (mgrUser) {
            reportingManagerId = mgrUser.employee_id;
            reportingManagerName = mgrUser.name;
          }
        } catch (_) {}
      }

      // If hodId is provided, resolve the HOD's name
      if (hodId) {
        try {
          const hUser = await User.findOne({
            where: sequelize.where(
              sequelize.fn("LOWER", sequelize.col("employee_id")),
              hodId.toLowerCase()
            )
          });
          if (hUser) {
            hodName = hUser.name;
          } else {
            const hEmp = await Employee.findOne({
              where: sequelize.where(
                sequelize.fn("LOWER", sequelize.col("employee_id")),
                hodId.toLowerCase()
              )
            });
            if (hEmp) {
              hodName = `${hEmp.first_name || ""} ${hEmp.last_name || ""}`.trim() || hEmp.name;
            }
          }
        } catch (_) {}
      } else if (hodName && hodName !== "N/A" && hodName !== "None") {
        try {
          const hUser = await User.findOne({
            where: {
              name: { [Op.iLike]: hodName.trim() }
            }
          });
          if (hUser) {
            hodId = hUser.employee_id;
            hodName = hUser.name;
          }
        } catch (_) {}
      }

      // If teamLeadId is provided, resolve team lead name
      if (teamLeadId) {
        try {
          const tlUser = await User.findOne({
            where: sequelize.where(
              sequelize.fn("LOWER", sequelize.col("employee_id")),
              teamLeadId.toLowerCase()
            )
          });
          if (tlUser) {
            teamLeadName = tlUser.name;
          } else {
            const tlEmp = await Employee.findOne({
              where: sequelize.where(
                sequelize.fn("LOWER", sequelize.col("employee_id")),
                teamLeadId.toLowerCase()
              )
            });
            if (tlEmp) {
              teamLeadName = `${tlEmp.first_name || ""} ${tlEmp.last_name || ""}`.trim() || tlEmp.name;
            }
          }
        } catch (_) {}
      } else if (teamLeadName && teamLeadName !== "N/A" && teamLeadName !== "None") {
        try {
          const tlUser = await User.findOne({
            where: {
              name: { [Op.iLike]: teamLeadName.trim() }
            }
          });
          if (tlUser) {
            teamLeadId = tlUser.employee_id;
            teamLeadName = tlUser.name;
          }
        } catch (_) {}
      }

      if (!resolvedDeptId && dept) {
        try {
          const matchedD = await Department.findOne({
            where: {
              [Op.or]: [
                { dept_name: { [Op.iLike]: dept.trim() } },
                { dept_code: { [Op.iLike]: dept.trim() } }
              ]
            }
          });
          if (matchedD) resolvedDeptId = matchedD.id;
        } catch (_) {}
      }

      if (!hodId && resolvedDeptId) {
        try {
          const dRec = await Department.findByPk(resolvedDeptId);
          if (dRec && dRec.hod_employee_id) {
            hodId = dRec.hod_employee_id;
            hodName = dRec.hod_name || hodName || "Department Head";
          }
        } catch (_) {}
      }

      if (!resolvedDesigId && designation) {
        try {
          const matchedDes = await Designation.findOne({
            where: {
              [Op.or]: [
                { title: { [Op.iLike]: designation.trim() } },
                { code: { [Op.iLike]: designation.trim() } }
              ]
            }
          });
          if (matchedDes) {
            resolvedDesigId = matchedDes.id;
            if (!resolvedGradeId) resolvedGradeId = matchedDes.grade_id;
          }
        } catch (_) {}
      }

      const isPermanentEmp = (req.body.employment_type || "Permanent").toLowerCase() === "permanent";
      let facilitiesData = req.body.facilities;
      if (!facilitiesData) {
        facilitiesData = {
          advance: isPermanentEmp,
          loan: isPermanentEmp,
          insurance: isPermanentEmp,
          gratuity: isPermanentEmp
        };
      }
      const facilitiesJson = typeof facilitiesData === "string" ? facilitiesData : JSON.stringify(facilitiesData);
      const parsedEsiThreshold = (req.body.esi_threshold != null && req.body.esi_threshold !== "" && !req.body.use_global_esi)
        ? parseFloat(req.body.esi_threshold)
        : null;

      const isActive = status === "Active";

      const rawJobRole = job_role ? job_role.toLowerCase().trim() : "employee";
      const resolvedJobRole = rawJobRole === "employees" ? "employee" : rawJobRole;

      const resolvedHighestQual = resolveHighestQualification(req.body.highest_qualification, req.body.education);
      const finalHighestQual = (resolvedHighestQual && resolvedHighestQual !== "Not Specified") ? resolvedHighestQual : (req.body.highest_qualification ? req.body.highest_qualification.trim() : null);

      const newUser = await User.create({
        employee_id: normalizedEmployeeCode,
        name: name.trim(),
        email: primaryEmail,
        work_email: normalizedWorkEmail,
        personal_email: normalizedPersonalEmail,
        pan_no: normalizedPanNo,
        aadhaar_no: normalizedAadhaarNo,
        document_status: docStatus,
        password: passwordHash,
        role: resolvedJobRole,
        is_active: isActive,
        status: status || (isActive ? "Active" : "Inactive"),
        current_salary: current_salary ? parseFloat(current_salary) : null,
        dept: dept ? dept.trim() : null,
        designation: designation ? designation.trim() : null,
        group_name: group_name ? group_name.trim() : "TATA Company",
        company_name: company_name ? company_name.trim() : "TATA Steel",
        work_location: work_location ? work_location.trim() : "Kolkata",
        joining_date: joining_date || null,
        reporting_manager: reportingManagerName ? reportingManagerName.trim() : "N/A",
        department_id: resolvedDeptId,
        designation_id: resolvedDesigId,
        grade_id: resolvedGradeId,
        reporting_manager_id: reportingManagerId,
        team_lead_id: teamLeadId || null,
        team_lead_name: teamLeadName ? teamLeadName.trim() : "N/A",
        hod_id: hodId || null,
        hod_name: hodName ? hodName.trim() : "N/A",
        phone_no: phone_no ? phone_no.trim() : null,
        highest_qualification: finalHighestQual,
        kpi: kpi ? kpi.trim() : null,
        employment_type: req.body.employment_type || "Permanent",
        tabs_enabled: tabs_enabled === true || tabs_enabled === "true",
        enabled_tabs: tabsString || "1,2,3,4",
        facilities: facilitiesJson,
        esi_threshold: parsedEsiThreshold
      });

      // Sync to employees table
      try {
        const nameParts = name.trim().split(/\s+/);
        const firstName = nameParts[0] || "";
        const lastName = nameParts.slice(1).join(" ") || "";

        await Employee.create({
          employee_id: normalizedEmployeeCode,
          first_name: firstName,
          last_name: lastName,
          email: primaryEmail,
          work_email: normalizedWorkEmail,
          personal_email: normalizedPersonalEmail,
          pan_no: normalizedPanNo,
          aadhaar_no: normalizedAadhaarNo,
          document_status: docStatus,
          status: status || "Active",
          job_role: job_role || "employee",
          dept: dept ? dept.trim() : null,
          designation: designation ? designation.trim() : null,
          group_name: group_name ? group_name.trim() : "TATA Company",
          company_name: company_name ? company_name.trim() : "TATA Steel",
          work_location: work_location ? work_location.trim() : "Kolkata",
          current_salary: current_salary ? parseFloat(current_salary) : null,
          joining_date: joining_date || null,
          reporting_manager: reportingManagerName ? reportingManagerName.trim() : "N/A",
          department_id: resolvedDeptId,
          designation_id: resolvedDesigId,
          grade_id: resolvedGradeId,
          reporting_manager_id: reportingManagerId,
          team_lead_id: teamLeadId || null,
          team_lead_name: teamLeadName ? teamLeadName.trim() : "N/A",
          hod_id: hodId || null,
          hod_name: hodName ? hodName.trim() : "N/A",
          phone_no: phone_no ? phone_no.trim() : null,
          highest_qualification: finalHighestQual,
          kpi: kpi ? kpi.trim() : null,
          employment_type: req.body.employment_type || "Permanent",
          tabs_enabled: tabs_enabled === true || tabs_enabled === "true",
          enabled_tabs: tabsString || "1,2,3,4",
          facilities: facilitiesJson,
          esi_threshold: parsedEsiThreshold
        });
      } catch (err) {
        console.error("Failed to create employee profile in employees table:", err.message);
      }

      // Send welcome email with login credentials to work email
      let emailSent = false;
      let emailError = null;
      try {
        await sendCredentialsEmail(primaryEmail, name.trim(), normalizedEmployeeCode, defaultPassword);
        emailSent = true;
      } catch (mailErr) {
        emailError = mailErr.message;
        console.error("Failed to send welcome credentials email:", mailErr.message);
      }

      return res.status(201).json({
        success: true,
        message: emailSent
          ? `Employee added successfully! Login credentials with Employee Code (${normalizedEmployeeCode}) have been sent to ${primaryEmail}.`
          : `Employee added successfully. (Note: Email delivery failed: ${emailError || "Check SMTP settings"}). Please share Employee Code: ${normalizedEmployeeCode} with the user.`,
        email_sent: emailSent,
        employee: {
          id: newUser.id,
          employee_code: newUser.employee_id,
          name: newUser.name,
          email: newUser.email,
          work_email: newUser.work_email,
          personal_email: newUser.personal_email,
          pan_no: newUser.pan_no,
          aadhaar_no: newUser.aadhaar_no,
          document_status: newUser.document_status,
          job_role: newUser.role,
          tabs_enabled: newUser.tabs_enabled,
          enabled_tabs: newUser.enabled_tabs
        }
      });
    } catch (err) {
      console.error("Add employee error:", err.message);
      return res.status(500).json({ error: "Failed to add employee" });
    }
  },

  // POST /api/auth/employees/update
  async updateEmployee(req, res) {
    try {
      const {
        employee_code,
        name,
        email,
        work_email,
        personal_email,
        pan_no,
        aadhaar_no,
        request_documents,
        document_status,
        job_role,
        status,
        current_salary,
        dept,
        designation,
        joining_date,
        reporting_manager,
        phone_no,
        kpi,
        tabs_enabled,
        enabled_tabs
      } = req.body;

      const primaryEmail = (work_email || email || "").toLowerCase().trim();
      const normalizedPersonalEmail = personal_email !== undefined ? (personal_email ? personal_email.toLowerCase().trim() : null) : undefined;

      if (!employee_code || !name || !primaryEmail || !dept || !designation || !current_salary || !joining_date || !reporting_manager || !phone_no) {
        return res.status(400).json({ error: "All required fields must be filled (including Work Email)" });
      }

      const user = await User.findOne({
        where: sequelize.where(
          sequelize.fn("LOWER", sequelize.col("employee_id")),
          employee_code.toLowerCase().trim()
        )
      });

      if (!user) {
        return res.status(404).json({ error: "Employee not found" });
      }

      // Convert array to comma-separated string if it is an array
      let tabsString = "";
      if (Array.isArray(enabled_tabs)) {
        tabsString = enabled_tabs.join(",");
      } else if (typeof enabled_tabs === "string") {
        tabsString = enabled_tabs;
      }

      const isActive = status === "Active";

      const rawUpdateJobRole = job_role ? job_role.toLowerCase().trim() : "employee";
      const resolvedUpdateJobRole = rawUpdateJobRole === "employees" ? "employee" : rawUpdateJobRole;

      let reportingManagerId = req.body.reporting_manager_id !== undefined
        ? (req.body.reporting_manager_id ? String(req.body.reporting_manager_id).trim() : null)
        : (user.reporting_manager_id || null);
      let reportingManagerName = reporting_manager !== undefined
        ? (reporting_manager ? reporting_manager.trim() : null)
        : (user.reporting_manager || null);

      // Circular check: cannot report to self
      if (reportingManagerId && reportingManagerId.toLowerCase() === employee_code.trim().toLowerCase()) {
        return res.status(400).json({ error: "An employee cannot report to themselves." });
      }

      // If reportingManagerId is provided/changed, resolve manager name
      if (reportingManagerId) {
        try {
          const mgrUser = await User.findOne({
            where: sequelize.where(
              sequelize.fn("LOWER", sequelize.col("employee_id")),
              reportingManagerId.toLowerCase()
            )
          });
          if (mgrUser) {
            reportingManagerName = mgrUser.name;
          } else {
            const mgrEmp = await Employee.findOne({
              where: sequelize.where(
                sequelize.fn("LOWER", sequelize.col("employee_id")),
                reportingManagerId.toLowerCase()
              )
            });
            if (mgrEmp) {
              reportingManagerName = `${mgrEmp.first_name || ""} ${mgrEmp.last_name || ""}`.trim() || mgrEmp.name;
            }
          }
        } catch (_) {}
      } else if (reportingManagerName && reportingManagerName !== "N/A" && reportingManagerName !== "None") {
        try {
          const mgrUser = await User.findOne({
            where: {
              name: { [Op.iLike]: reportingManagerName.trim() }
            }
          });
          if (mgrUser) {
            reportingManagerId = mgrUser.employee_id;
            reportingManagerName = mgrUser.name;
          }
        } catch (_) {}
      }

      // Auto-resolve Department, Designation, and Grade IDs on update
      let resolvedUpdateDeptId = req.body.department_id !== undefined ? (req.body.department_id ? parseInt(req.body.department_id, 10) : null) : user.department_id;
      let resolvedUpdateDesigId = req.body.designation_id !== undefined ? (req.body.designation_id ? parseInt(req.body.designation_id, 10) : null) : user.designation_id;
      let resolvedUpdateGradeId = req.body.grade_id !== undefined ? (req.body.grade_id ? parseInt(req.body.grade_id, 10) : null) : user.grade_id;

      if (!resolvedUpdateDeptId && dept) {
        try {
          const matchedD = await Department.findOne({
            where: {
              [Op.or]: [
                { dept_name: { [Op.iLike]: dept.trim() } },
                { dept_code: { [Op.iLike]: dept.trim() } }
              ]
            }
          });
          if (matchedD) resolvedUpdateDeptId = matchedD.id;
        } catch (_) {}
      }

      if (!resolvedUpdateDesigId && designation) {
        try {
          const matchedDes = await Designation.findOne({
            where: {
              [Op.or]: [
                { title: { [Op.iLike]: designation.trim() } },
                { code: { [Op.iLike]: designation.trim() } }
              ]
            }
          });
          if (matchedDes) {
            resolvedUpdateDesigId = matchedDes.id;
            if (!resolvedUpdateGradeId) resolvedUpdateGradeId = matchedDes.grade_id;
          }
        } catch (_) {}
      }

      // Auto-resolve Department Head / HOD ID & Name
      let hodId = req.body.hod_id !== undefined
        ? (req.body.hod_id ? String(req.body.hod_id).trim() : null)
        : (user.hod_id || null);
      let hodName = req.body.hod_name !== undefined
        ? (req.body.hod_name ? req.body.hod_name.trim() : null)
        : (user.hod_name || null);

      if (hodId) {
        try {
          const hodUser = await User.findOne({
            where: sequelize.where(
              sequelize.fn("LOWER", sequelize.col("employee_id")),
              hodId.toLowerCase()
            )
          });
          if (hodUser) {
            hodName = hodUser.name;
          } else {
            const hodEmp = await Employee.findOne({
              where: sequelize.where(
                sequelize.fn("LOWER", sequelize.col("employee_id")),
                hodId.toLowerCase()
              )
            });
            if (hodEmp) {
              hodName = `${hodEmp.first_name || ""} ${hodEmp.last_name || ""}`.trim() || hodEmp.name;
            }
          }
        } catch (_) {}
      } else if (hodName && hodName !== "N/A" && hodName !== "None") {
        try {
          const hodUser = await User.findOne({
            where: {
              name: { [Op.iLike]: hodName.trim() }
            }
          });
          if (hodUser) {
            hodId = hodUser.employee_id;
            hodName = hodUser.name;
          }
        } catch (_) {}
      }

      // If still no hodId, check resolvedUpdateDeptId fallback
      if (!hodId && resolvedUpdateDeptId) {
        try {
          const dRec = await Department.findByPk(resolvedUpdateDeptId);
          if (dRec && dRec.hod_employee_id) {
            hodId = dRec.hod_employee_id;
            hodName = dRec.hod_name || hodName || "Department Head";
          }
        } catch (_) {}
      }

      // Auto-resolve Team Lead (TL) ID & Name
      let teamLeadId = req.body.team_lead_id !== undefined
        ? (req.body.team_lead_id ? String(req.body.team_lead_id).trim() : null)
        : (user.team_lead_id || null);
      let teamLeadName = req.body.team_lead_name !== undefined
        ? (req.body.team_lead_name ? req.body.team_lead_name.trim() : null)
        : (user.team_lead_name || null);

      if (teamLeadId) {
        try {
          const tlUser = await User.findOne({
            where: sequelize.where(
              sequelize.fn("LOWER", sequelize.col("employee_id")),
              teamLeadId.toLowerCase()
            )
          });
          if (tlUser) {
            teamLeadName = tlUser.name;
          } else {
            const tlEmp = await Employee.findOne({
              where: sequelize.where(
                sequelize.fn("LOWER", sequelize.col("employee_id")),
                teamLeadId.toLowerCase()
              )
            });
            if (tlEmp) {
              teamLeadName = `${tlEmp.first_name || ""} ${tlEmp.last_name || ""}`.trim() || tlEmp.name;
            }
          }
        } catch (_) {}
      } else if (teamLeadName && teamLeadName !== "N/A" && teamLeadName !== "None") {
        try {
          const tlUser = await User.findOne({
            where: {
              name: { [Op.iLike]: teamLeadName.trim() }
            }
          });
          if (tlUser) {
            teamLeadId = tlUser.employee_id;
            teamLeadName = tlUser.name;
          }
        } catch (_) {}
      }

      // Check if role, designation, or grade (rank/band) was modified
      const currentRole = (user.role || "").toLowerCase().trim();
      const newRole = resolvedUpdateJobRole;
      const roleChanged = currentRole !== newRole;

      const currentDesig = (user.designation || "").trim();
      const newDesig = (designation ? designation.trim() : "");
      const desigChanged = (newDesig && currentDesig.toLowerCase() !== newDesig.toLowerCase()) ||
        (resolvedUpdateDesigId && user.designation_id !== resolvedUpdateDesigId);

      const currentGradeId = user.grade_id;
      const gradeChanged = Boolean(resolvedUpdateGradeId && currentGradeId !== resolvedUpdateGradeId);

      const roleOrRankOrBandChanged = roleChanged || desigChanged || gradeChanged;
      const now = new Date();

      const userUpdateFields = {
        name: name.trim(),
        ...(roleOrRankOrBandChanged ? { role_updated_at: now } : {}),
        ...(primaryEmail ? { email: primaryEmail, work_email: primaryEmail } : {}),
        ...(normalizedPersonalEmail !== undefined ? { personal_email: normalizedPersonalEmail } : {}),
        ...(pan_no !== undefined ? { pan_no: pan_no ? pan_no.toUpperCase().trim() : null } : {}),
        ...(aadhaar_no !== undefined ? { aadhaar_no: aadhaar_no ? aadhaar_no.trim() : null } : {}),
        role: resolvedUpdateJobRole,
        is_active: isActive,
        status: status || (isActive ? "Active" : "Inactive"),
        current_salary: current_salary ? parseFloat(current_salary) : null,
        dept: dept ? dept.trim() : null,
        designation: designation ? designation.trim() : null,
        department_id: resolvedUpdateDeptId,
        designation_id: resolvedUpdateDesigId,
        grade_id: resolvedUpdateGradeId,
        ...(req.body.group_name !== undefined ? { group_name: req.body.group_name ? req.body.group_name.trim() : null } : {}),
        ...(req.body.company_name !== undefined ? { company_name: req.body.company_name ? req.body.company_name.trim() : null } : {}),
        ...(req.body.work_location !== undefined ? { work_location: req.body.work_location ? req.body.work_location.trim() : null } : {}),
        joining_date: joining_date || null,
        reporting_manager: reportingManagerName || "N/A",
        reporting_manager_id: reportingManagerId || null,
        team_lead_id: teamLeadId || null,
        team_lead_name: teamLeadName || "N/A",
        hod_id: hodId || null,
        hod_name: hodName || "N/A",
        phone_no: phone_no ? phone_no.trim() : null,
        kpi: kpi ? kpi.trim() : null,
        ...(req.body.highest_qualification !== undefined ? { highest_qualification: req.body.highest_qualification ? req.body.highest_qualification.trim() : null } : {}),
        ...(req.body.employment_type !== undefined ? { employment_type: req.body.employment_type } : {}),
        ...(req.body.facilities !== undefined ? { facilities: typeof req.body.facilities === "string" ? req.body.facilities : JSON.stringify(req.body.facilities) } : {}),
        ...(req.body.esi_threshold !== undefined || req.body.use_global_esi !== undefined ? {
          esi_threshold: req.body.use_global_esi ? null : (req.body.esi_threshold != null && req.body.esi_threshold !== "" ? parseFloat(req.body.esi_threshold) : null)
        } : {}),
      };

      // Automatically recalculate and sync salary_structure if current_salary is updated
      if (current_salary != null && !isNaN(parseFloat(current_salary)) && parseFloat(current_salary) > 0) {
        const newSalary = parseFloat(current_salary);
        let existingStructure = null;
        if (user.salary_structure) {
          try {
            existingStructure = typeof user.salary_structure === "string" ? JSON.parse(user.salary_structure) : user.salary_structure;
          } catch {}
        }

        const globalEsiThreshold = await getGlobalEsiThreshold();
        const esiThreshold = userUpdateFields.esi_threshold !== undefined
          ? userUpdateFields.esi_threshold
          : (user.esi_threshold != null && !isNaN(parseFloat(user.esi_threshold)) ? parseFloat(user.esi_threshold) : globalEsiThreshold);
        const isEsiEligible = newSalary <= (esiThreshold || globalEsiThreshold);

        let userFac = { advance: true, loan: true, insurance: true, gratuity: true };
        if (req.body.facilities) {
          try { userFac = typeof req.body.facilities === "string" ? JSON.parse(req.body.facilities) : req.body.facilities; } catch {}
        } else if (user.facilities) {
          try { userFac = typeof user.facilities === "string" ? JSON.parse(user.facilities) : user.facilities; } catch {}
        } else if (existingStructure && existingStructure.facilities) {
          userFac = existingStructure.facilities;
        }

        const newBasic = Math.round(newSalary * 0.45);
        const newHra = Math.round(newSalary * 0.40);
        const newConveyance = Math.round(newSalary * 0.05) || 1600;
        const newMedical = Math.round(newSalary * 0.05) || 1250;
        const assigned = newBasic + newHra + newConveyance + newMedical;
        const newAllowance = Math.max(0, newSalary - assigned);

        const existingDeds = existingStructure?.deductions || {};
        let pt = existingDeds.professional_tax != null ? parseFloat(existingDeds.professional_tax) : (newSalary > 15000 ? 200 : 0);
        let it = existingDeds.income_tax != null ? parseFloat(existingDeds.income_tax) : 0;
        let pf = existingDeds.pf != null ? parseFloat(existingDeds.pf) : Math.round(newBasic * 0.12);
        let esi = 0;
        let mediclaim = 0;

        if (!userFac.insurance) {
          esi = 0;
          mediclaim = 0;
        } else if (existingStructure && existingStructure.deductions) {
          if (isEsiEligible) {
            esi = parseFloat(existingDeds.esi != null ? existingDeds.esi : (existingDeds.mediclaim || 0)) || 0;
            mediclaim = 0;
          } else {
            mediclaim = parseFloat(existingDeds.mediclaim != null ? existingDeds.mediclaim : (existingDeds.esi || 0)) || 0;
            esi = 0;
          }
        } else {
          if (isEsiEligible) {
            esi = Math.round(newSalary * 0.0075);
            mediclaim = 0;
          } else {
            mediclaim = newSalary > 25000 ? 750 : 500;
            esi = 0;
          }
        }

        const adj = existingStructure?.adjustments || {};

      const isPerm = userUpdateFields.employment_type
          ? String(userUpdateFields.employment_type).toLowerCase() === "permanent"
          : (user.employment_type || "Permanent").toLowerCase() === "permanent";
        const empTypeStr = isPerm ? "Permanent" : (userUpdateFields.employment_type || user.employment_type || "Permanent");

        const advDed = isPerm && userFac.advance ? (parseFloat(adj.advance_deduction) || 0) : 0;
        const loanEmi = isPerm && userFac.loan ? (parseFloat(adj.loan_emi) || 0) : 0;
        const insDed = isPerm && userFac.insurance ? (parseFloat(adj.insurance_deduction) || 0) : 0;
        const tds = parseFloat(existingDeds.tds) || 0;
        const lop = parseFloat(existingDeds.lop) || 0;

        const totalDeductions = pt + it + pf + (isEsiEligible ? esi : mediclaim) + insDed + advDed + loanEmi + tds + lop;
        const netSalary = Math.max(0, newSalary - totalDeductions);

        const newStructure = {
          employment_type: empTypeStr,
          is_permanent: isPerm,
          earnings: {
            basic: newBasic,
            hra: newHra,
            allowance: newAllowance,
            conveyance: newConveyance,
            medical: newMedical
          },
          deductions: {
            professional_tax: pt,
            income_tax: it,
            pf,
            esi: isEsiEligible ? esi : 0,
            mediclaim: !isEsiEligible ? mediclaim : 0,
            insurance: insDed,
            advance_deduction: advDed,
            loan_emi: loanEmi,
            tds,
            lop
          },
          adjustments: {
            ...(adj || {}),
            is_permanent: isPerm,
            employment_type: empTypeStr,
            insurance_deduction: insDed,
            advance_deduction: advDed,
            loan_emi: loanEmi
          },
          gross_salary: newSalary,
          total_deductions: totalDeductions,
          net_salary: netSalary,
          facilities: userFac,
          esi_threshold: esiThreshold,
          updated_at: new Date().toISOString()
        };

        userUpdateFields.salary_structure = JSON.stringify(newStructure);
      }

      if (document_status !== undefined) {
        userUpdateFields.document_status = document_status;
      } else if (request_documents && (!user.document_status || user.document_status === "Not Uploaded")) {
        userUpdateFields.document_status = "Pending Upload";
      }

      if (tabs_enabled !== undefined) {
        userUpdateFields.tabs_enabled = tabs_enabled === true || tabs_enabled === "true";
      }

      if (enabled_tabs !== undefined && enabled_tabs !== null) {
        let tabsString = "";
        if (Array.isArray(enabled_tabs)) {
          tabsString = enabled_tabs.join(",");
        } else if (typeof enabled_tabs === "string") {
          tabsString = enabled_tabs;
        }
        userUpdateFields.enabled_tabs = tabsString;
      }

      await user.update(userUpdateFields);

      // Sync to employees table
      try {
        const nameParts = name.trim().split(/\s+/);
        const firstName = nameParts[0] || "";
        const lastName = nameParts.slice(1).join(" ") || "";

        const empDefaults = {
          first_name: firstName,
          last_name: lastName,
          email: primaryEmail || user.email,
          work_email: primaryEmail || user.work_email || user.email,
          personal_email: normalizedPersonalEmail !== undefined ? normalizedPersonalEmail : user.personal_email,
          pan_no: userUpdateFields.pan_no !== undefined ? userUpdateFields.pan_no : user.pan_no,
          aadhaar_no: userUpdateFields.aadhaar_no !== undefined ? userUpdateFields.aadhaar_no : user.aadhaar_no,
          document_status: userUpdateFields.document_status !== undefined ? userUpdateFields.document_status : user.document_status,
          status: status || "Active",
          job_role: job_role || "employee",
          dept: dept ? dept.trim() : null,
          designation: designation ? designation.trim() : null,
          group_name: userUpdateFields.group_name !== undefined ? userUpdateFields.group_name : (user.group_name || "TATA Company"),
          company_name: userUpdateFields.company_name !== undefined ? userUpdateFields.company_name : (user.company_name || "TATA Steel"),
          work_location: userUpdateFields.work_location !== undefined ? userUpdateFields.work_location : (user.work_location || "Kolkata"),
          current_salary: current_salary ? parseFloat(current_salary) : null,
          joining_date: joining_date || null,
          reporting_manager: reportingManagerName || "N/A",
          reporting_manager_id: reportingManagerId || null,
          team_lead_id: teamLeadId || null,
          team_lead_name: teamLeadName || "N/A",
          hod_id: hodId || null,
          hod_name: hodName || "N/A",
          department_id: resolvedUpdateDeptId,
          designation_id: resolvedUpdateDesigId,
          grade_id: resolvedUpdateGradeId,
          phone_no: phone_no ? phone_no.trim() : null,
          highest_qualification: userUpdateFields.highest_qualification !== undefined ? userUpdateFields.highest_qualification : (user.highest_qualification || null),
          kpi: kpi ? kpi.trim() : null,
          employment_type: userUpdateFields.employment_type !== undefined ? userUpdateFields.employment_type : (user.employment_type || "Permanent"),
          salary_structure: userUpdateFields.salary_structure || user.salary_structure || null,
          tabs_enabled: userUpdateFields.tabs_enabled !== undefined ? userUpdateFields.tabs_enabled : user.tabs_enabled,
          enabled_tabs: userUpdateFields.enabled_tabs !== undefined ? userUpdateFields.enabled_tabs : user.enabled_tabs
        };

        const [emp, created] = await Employee.findOrCreate({
          where: { employee_id: employee_code.trim() },
          defaults: empDefaults
        });

        if (!created) {
          const empUpdateFields = {
            first_name: firstName,
            last_name: lastName,
            ...(primaryEmail ? { email: primaryEmail, work_email: primaryEmail } : {}),
            ...(normalizedPersonalEmail !== undefined ? { personal_email: normalizedPersonalEmail } : {}),
            ...(userUpdateFields.pan_no !== undefined ? { pan_no: userUpdateFields.pan_no } : {}),
            ...(userUpdateFields.aadhaar_no !== undefined ? { aadhaar_no: userUpdateFields.aadhaar_no } : {}),
            ...(userUpdateFields.document_status !== undefined ? { document_status: userUpdateFields.document_status } : {}),
            ...(userUpdateFields.employment_type !== undefined ? { employment_type: userUpdateFields.employment_type } : {}),
            status: status || "Active",
            job_role: resolvedUpdateJobRole,
            dept: dept ? dept.trim() : null,
            designation: designation ? designation.trim() : null,
            ...(userUpdateFields.group_name !== undefined ? { group_name: userUpdateFields.group_name } : {}),
            ...(userUpdateFields.company_name !== undefined ? { company_name: userUpdateFields.company_name } : {}),
            ...(userUpdateFields.work_location !== undefined ? { work_location: userUpdateFields.work_location } : {}),
            current_salary: current_salary ? parseFloat(current_salary) : null,
            joining_date: joining_date || null,
            reporting_manager: reportingManagerName || "N/A",
            reporting_manager_id: reportingManagerId || null,
            team_lead_id: teamLeadId || null,
            team_lead_name: teamLeadName || "N/A",
            hod_id: hodId || null,
            hod_name: hodName || "N/A",
            department_id: resolvedUpdateDeptId,
            designation_id: resolvedUpdateDesigId,
            grade_id: resolvedUpdateGradeId,
            phone_no: phone_no ? phone_no.trim() : null,
            ...(userUpdateFields.highest_qualification !== undefined ? { highest_qualification: userUpdateFields.highest_qualification } : {}),
            kpi: kpi ? kpi.trim() : null,
            ...(roleOrRankOrBandChanged ? { role_updated_at: now } : {}),
          };
          if (userUpdateFields.salary_structure !== undefined) {
            empUpdateFields.salary_structure = userUpdateFields.salary_structure;
          }
          if (userUpdateFields.tabs_enabled !== undefined) {
            empUpdateFields.tabs_enabled = userUpdateFields.tabs_enabled;
          }
          if (userUpdateFields.enabled_tabs !== undefined) {
            empUpdateFields.enabled_tabs = userUpdateFields.enabled_tabs;
          }
          await emp.update(empUpdateFields);
        }
      } catch (err) {
        console.error("Failed to sync employee update to employees table:", err.message);
      }

      // Sync to attendance table
      try {
        const targetDept = (job_role === "hr" || job_role === "hrmanager" || job_role === "admin") ? "HR" : (dept ? dept.trim() : "Other");
        await Attendance.update(
          { dept: targetDept },
          {
            where: sequelize.where(
              sequelize.fn("LOWER", sequelize.col("employee_id")),
              employee_code.toLowerCase().trim()
            )
          }
        );
      } catch (err) {
        console.error("Failed to sync department update to attendance table:", err.message);
      }

      // Notify employee in real-time if role, rank, or band changed
      if (roleOrRankOrBandChanged) {
        try {
          const { sendRealtimeNotification, getIO } = require("../socket");
          const targetEmpId = String(user.employee_id || employee_code).trim();

          const io = getIO();
          if (io) {
            const socketRoom = `user:${targetEmpId.toUpperCase()}`;
            io.to(socketRoom).emit("role_updated", {
              employee_id: targetEmpId,
              title: "Role & Permissions Updated",
              message: "Your role has been updated, please re-login to enjoy seamless workflow",
              requires_relogin: true,
              role_changed: roleChanged,
              desig_changed: desigChanged,
              grade_changed: gradeChanged,
              new_role: userUpdateFields.role,
              new_designation: userUpdateFields.designation,
              timestamp: now.toISOString(),
            });
          }

          await sendRealtimeNotification({
            recipient_id: targetEmpId,
            title: "Role & Permissions Updated ⚡",
            message: "Your role has been updated, please re-login to enjoy seamless workflow",
            type: "role_updated",
            category: "General",
            priority: "urgent",
            source_module: "role_management",
            created_by: req.user?.name || "System Administrator",
          });
        } catch (notifErr) {
          console.warn("Failed to dispatch role updated notification:", notifErr.message);
        }
      }

      return res.json({
        success: true,
        message: "Employee updated successfully",
        employee: {
          id: user.id,
          employee_code: user.employee_id,
          name: user.name,
          email: user.email,
          job_role: user.role,
          tabs_enabled: user.tabs_enabled,
          enabled_tabs: user.enabled_tabs
        }
      });
    } catch (err) {
      console.error("Update employee error:", err.message);
      return res.status(500).json({ error: "Failed to update employee" });
    }
  },

  // POST /api/auth/employees/delete
  async deleteEmployee(req, res) {
    try {
      const { employee_code } = req.body;
      if (!employee_code) {
        return res.status(400).json({ error: "Employee ID is required" });
      }

      await User.destroy({
        where: sequelize.where(
          sequelize.fn("LOWER", sequelize.col("employee_id")),
          employee_code.toLowerCase().trim()
        )
      });

      try {
        await Employee.destroy({
          where: sequelize.where(
            sequelize.fn("LOWER", sequelize.col("employee_id")),
            employee_code.toLowerCase().trim()
          )
        });
      } catch (err) {
        console.error("Failed to delete from employees table:", err.message);
      }

      return res.json({ success: true, message: "Employee deleted successfully" });
    } catch (err) {
      console.error("Delete employee error:", err.message);
      return res.status(500).json({ error: "Failed to delete employee" });
    }
  },

  // POST /api/auth/employees/toggle-tabs
  async toggleEmployeeTabs(req, res) {
    try {
      const { employee_code, tabs_enabled } = req.body;
      if (!employee_code) {
        return res.status(400).json({ error: "Employee ID is required" });
      }

      const user = await User.findOne({
        where: sequelize.where(
          sequelize.fn("LOWER", sequelize.col("employee_id")),
          employee_code.toLowerCase().trim()
        )
      });

      if (!user) {
        return res.status(404).json({ error: "Employee not found" });
      }

      const isEnabled = tabs_enabled === true || tabs_enabled === "true";
      await user.update({ tabs_enabled: isEnabled });

      try {
        const emp = await Employee.findOne({
          where: sequelize.where(
            sequelize.fn("LOWER", sequelize.col("employee_id")),
            employee_code.toLowerCase().trim()
          )
        });
        if (emp) {
          await emp.update({ tabs_enabled: isEnabled });
        }
      } catch (err) {
        console.error("Failed to sync toggle-tabs to employees table:", err.message);
      }

      return res.json({
        success: true,
        message: isEnabled ? "All tabs enabled for employee" : "Employee tabs restricted",
        tabs_enabled: user.tabs_enabled
      });
    } catch (err) {
      console.error("Toggle employee tabs error:", err.message);
      return res.status(500).json({ error: "Failed to toggle employee tabs" });
    }
  },

  // POST /api/auth/employees/update-tabs
  async updateEmployeeTabs(req, res) {
    try {
      const { employee_code, enabled_tabs } = req.body;
      if (!employee_code) {
        return res.status(400).json({ error: "Employee ID is required" });
      }

      const user = await User.findOne({
        where: sequelize.where(
          sequelize.fn("LOWER", sequelize.col("employee_id")),
          employee_code.toLowerCase().trim()
        )
      });

      if (!user) {
        return res.status(404).json({ error: "Employee not found" });
      }

      let tabsString = "";
      if (Array.isArray(enabled_tabs)) {
        tabsString = enabled_tabs.join(",");
      } else if (typeof enabled_tabs === "string") {
        tabsString = enabled_tabs;
      }

      await user.update({ enabled_tabs: tabsString, tabs_enabled: false });

      try {
        const emp = await Employee.findOne({
          where: sequelize.where(
            sequelize.fn("LOWER", sequelize.col("employee_id")),
            employee_code.toLowerCase().trim()
          )
        });
        if (emp) {
          await emp.update({ enabled_tabs: tabsString, tabs_enabled: false });
        }
      } catch (err) {
        console.error("Failed to sync enabled_tabs to employees table:", err.message);
      }

      return res.json({
        success: true,
        message: "Employee tabs updated successfully",
        enabled_tabs: user.enabled_tabs,
        tabs_enabled: user.tabs_enabled
      });
    } catch (err) {
      console.error("Update employee tabs error:", err.message);
      return res.status(500).json({ error: "Failed to update employee tabs" });
    }
  },

  // GET /api/auth/employee/:empId
  async getEmployeeByCode(req, res) {
    try {
      const { empId } = req.params;
      const targetCode = resolveTargetEmpId(req, empId);
      const user = await User.findOne({
        where: sequelize.where(
          sequelize.fn("LOWER", sequelize.col("employee_id")),
          targetCode.toLowerCase().trim()
        )
      });

      if (!user) {
        return res.status(404).json({ success: false, error: "Employee not found" });
      }

      // Check for resignation records to determine exit/relieving date
      let resignation = null;
      try {
        resignation = await Resignation.findOne({
          where: sequelize.where(
            sequelize.fn("LOWER", sequelize.col("employee_id")),
            targetCode.toLowerCase().trim()
          ),
          order: [["id", "DESC"]]
        });
      } catch (err) {
        console.warn("Could not fetch resignation details for employee:", err.message);
      }

      // Employee status: Active, Inactive, Resigned
      const statusValue = user.status || (user.is_active ? "Active" : "Inactive");
      const isStatusActive = String(statusValue).toLowerCase() === "active";
      const isResigned = String(statusValue).toLowerCase() === "resigned" || (
        !isStatusActive && resignation && ["Approved", "Accepted", "Completed", "Relieved"].includes(resignation.status)
      );

      const relievingDate = isResigned
        ? (resignation?.hr_confirmed_lwd || resignation?.last_working_date || user.updated_at || user.updatedAt)
        : null;

      // Check employee record in employees table as well for latest fields
      let empRecord = null;
      try {
        empRecord = await Employee.findOne({
          where: sequelize.where(
            sequelize.fn("LOWER", sequelize.col("employee_id")),
            targetCode.toLowerCase().trim()
          )
        });
      } catch (_) {}

      let resolvedMgrId = user.reporting_manager_id || empRecord?.reporting_manager_id || null;
      let resolvedMgrName = user.reporting_manager || empRecord?.reporting_manager || null;

      if (resolvedMgrId) {
        try {
          const mgr = await User.findOne({
            where: sequelize.where(sequelize.fn("LOWER", sequelize.col("employee_id")), resolvedMgrId.toLowerCase().trim())
          });
          if (mgr) resolvedMgrName = mgr.name;
        } catch (_) {}
      } else if (resolvedMgrName && resolvedMgrName !== "N/A" && resolvedMgrName !== "None") {
        try {
          const mgr = await User.findOne({
            where: { name: { [Op.iLike]: resolvedMgrName.trim() } }
          });
          if (mgr) resolvedMgrId = mgr.employee_id;
        } catch (_) {}
      }

      let resolvedHodId = user.hod_id || empRecord?.hod_id || null;
      let resolvedHodName = user.hod_name || empRecord?.hod_name || null;

      if (!resolvedHodId && (user.department_id || empRecord?.department_id)) {
        try {
          const deptRec = await Department.findByPk(user.department_id || empRecord?.department_id);
          if (deptRec && deptRec.hod_employee_id) {
            resolvedHodId = deptRec.hod_employee_id;
            resolvedHodName = deptRec.hod_name || resolvedHodName || "Department Head";
          }
        } catch (_) {}
      }

      if (resolvedHodId) {
        try {
          const hod = await User.findOne({
            where: sequelize.where(sequelize.fn("LOWER", sequelize.col("employee_id")), resolvedHodId.toLowerCase().trim())
          });
          if (hod) resolvedHodName = hod.name;
        } catch (_) {}
      } else if (resolvedHodName && resolvedHodName !== "N/A" && resolvedHodName !== "None") {
        try {
          const hod = await User.findOne({
            where: { name: { [Op.iLike]: resolvedHodName.trim() } }
          });
          if (hod) resolvedHodId = hod.employee_id;
        } catch (_) {}
      }

      let resolvedTlId = user.team_lead_id || empRecord?.team_lead_id || null;
      let resolvedTlName = user.team_lead_name || empRecord?.team_lead_name || null;

      if (resolvedTlId) {
        try {
          const tl = await User.findOne({
            where: sequelize.where(sequelize.fn("LOWER", sequelize.col("employee_id")), resolvedTlId.toLowerCase().trim())
          });
          if (tl) resolvedTlName = tl.name;
        } catch (_) {}
      } else if (resolvedTlName && resolvedTlName !== "N/A" && resolvedTlName !== "None") {
        try {
          const tl = await User.findOne({
            where: { name: { [Op.iLike]: resolvedTlName.trim() } }
          });
          if (tl) resolvedTlId = tl.employee_id;
        } catch (_) {}
      }

      const employee = {
        id: user.id,
        name: user.name,
        first_name: user.name,
        email: user.email,
        work_email: user.work_email || user.email,
        personal_email: user.personal_email || "",
        employee_id: user.employee_id,
        role: user.role,
        is_active: user.is_active,
        status: statusValue,
        employment_type: user.employment_type || "Permanent",
        current_salary: user.current_salary,
        department: user.dept,
        designation: user.designation,
        department_id: user.department_id,
        designation_id: user.designation_id,
        grade_id: user.grade_id,
        reporting_manager_id: resolvedMgrId,
        joining_date: user.joining_date,
        reporting_manager: resolvedMgrName || "N/A",
        team_lead_id: resolvedTlId,
        team_lead_name: resolvedTlName || "N/A",
        is_team_lead: !((user.designationProfile && user.designationProfile.is_hod_role) || (user.gradeProfile && user.gradeProfile.rank_level >= 8)) && !!(
          (user.designationProfile && user.designationProfile.is_tl_role) ||
          (user.gradeProfile && user.gradeProfile.rank_level === 4) ||
          /team lead|tech lead|team leader|\btl\b/i.test(user.designation || "")
        ),
        hod_id: resolvedHodId,
        hod_name: resolvedHodName || "N/A",
        phone_no: user.phone_no,
        phone: user.phone_no,
        kpi: user.kpi,
        tabs_enabled: user.tabs_enabled,
        enabled_tabs: user.enabled_tabs,
        dob: user.dob,
        gender: user.gender,
        nationality: user.nationality,
        address_current: user.address_current,
        address_permanent: user.address_permanent,
        emergency_contact_name: user.emergency_contact_name,
        emergency_contact_phone: user.emergency_contact_phone,
        education: user.education || empRecord?.education,
        highest_qualification: resolveHighestQualification(user.highest_qualification || empRecord?.highest_qualification, user.education || empRecord?.education),
        family_details: user.family_details,
        certifications: user.certifications,
        passport_visa: user.passport_visa,
        bank_details: user.bank_details,
        doc_resume: user.doc_resume,
        doc_id: user.doc_id,
        doc_cert: user.doc_cert,
        profile_photo: user.profile_photo,
        blood_group: user.blood_group,
        religion: user.religion,
        total_experience: user.total_experience,
        previous_experience: user.previous_experience || user.total_experience || "",
        is_resigned: isResigned,
        relieving_date: relievingDate,
        last_working_date: resignation?.last_working_date || relievingDate,
        resignation_status: resignation?.status || (isResigned ? "Resigned" : null),
        marital_status: user.marital_status,
        document_status: user.document_status || "Not Uploaded",
        pan_no: user.pan_no || "",
        aadhaar_no: user.aadhaar_no || "",
        driving_license: user.driving_license || "",
        doc_pan: user.doc_pan,
        doc_aadhaar: user.doc_aadhaar,
        doc_payslips: user.doc_payslips,
        doc_exp_cert: user.doc_exp_cert,
        doc_last_company: user.doc_last_company,
        uploaded_documents: user.uploaded_documents,
        last_company_details: user.last_company_details,
        facilities: user.facilities ? (typeof user.facilities === "string" ? JSON.parse(user.facilities) : user.facilities) : null,
        esi_threshold: user.esi_threshold
      };

      return res.json({ success: true, employee, data: employee });
    } catch (err) {
      console.error("Get employee profile error:", err.message);
      return res.status(500).json({ success: false, error: "Failed to retrieve employee profile" });
    }
  },

  // POST /api/auth/employee/:empId/profile
  async updateDetailedProfile(req, res) {
    try {
      const { empId } = req.params;
      const targetCode = resolveTargetEmpId(req, empId);
      const {
        dob,
        gender,
        nationality,
        personal_email,
        address_current,
        address_permanent,
        emergency_contact_name,
        emergency_contact_phone,
        education,
        family_details,
        certifications,
        passport_visa,
        bank_details,
        blood_group,
        religion,
        total_experience,
        previous_experience,
        marital_status,
        pan_no,
        aadhaar_no,
        driving_license,
        last_company_details
      } = req.body;

      const user = await User.findOne({
        where: sequelize.where(
          sequelize.fn("LOWER", sequelize.col("employee_id")),
          targetCode.toLowerCase().trim()
        )
      });

      if (!user) {
        return res.status(404).json({ success: false, error: "Employee not found" });
      }

      // Group incoming files by fieldname (supports upload.any() array or upload.fields() object)
      let filesList = [];
      if (Array.isArray(req.files)) {
        filesList = req.files;
      } else if (req.files && typeof req.files === "object") {
        Object.values(req.files).forEach((arr) => {
          if (Array.isArray(arr)) filesList.push(...arr);
        });
      }
      const filesByField = {};
      filesList.forEach((f) => {
        if (!filesByField[f.fieldname]) filesByField[f.fieldname] = [];
        filesByField[f.fieldname].push(f);
      });

      const doc_resume = filesByField.doc_resume ? filesByField.doc_resume[0].filename : null;
      const doc_id = filesByField.doc_id ? filesByField.doc_id[0].filename : null;
      const doc_cert = filesByField.doc_cert ? filesByField.doc_cert[0].filename : null;
      const profile_photo = filesByField.profile_photo ? filesByField.profile_photo[0].filename : null;
      const doc_pan = filesByField.doc_pan ? filesByField.doc_pan[0].filename : null;
      const doc_aadhaar = filesByField.doc_aadhaar ? filesByField.doc_aadhaar[0].filename : null;

      // Handle multiple file uploads for payslips, experience certificates, last company docs
      const payslipsArr = filesByField.doc_payslips ? filesByField.doc_payslips.map(f => ({
        filename: f.filename,
        originalname: f.originalname,
        size: f.size,
        uploaded_at: new Date().toISOString()
      })) : null;

      const expCertArr = filesByField.doc_exp_cert ? filesByField.doc_exp_cert.map(f => ({
        filename: f.filename,
        originalname: f.originalname,
        size: f.size,
        uploaded_at: new Date().toISOString()
      })) : null;

      const lastCompanyArr = filesByField.doc_last_company ? filesByField.doc_last_company.map(f => ({
        filename: f.filename,
        originalname: f.originalname,
        size: f.size,
        uploaded_at: new Date().toISOString()
      })) : null;

      const genericDocsArr = filesByField.uploaded_documents ? filesByField.uploaded_documents.map(f => ({
        filename: f.filename,
        originalname: f.originalname,
        size: f.size,
        uploaded_at: new Date().toISOString()
      })) : null;

      let updatedPayslips = user.doc_payslips;
      if (req.body.doc_payslips && typeof req.body.doc_payslips === 'string' && req.body.doc_payslips.startsWith('[')) {
        updatedPayslips = req.body.doc_payslips;
      } else if (payslipsArr && payslipsArr.length > 0) {
        try {
          const prev = user.doc_payslips ? JSON.parse(user.doc_payslips) : [];
          const combined = Array.isArray(prev) ? [...prev, ...payslipsArr] : payslipsArr;
          updatedPayslips = JSON.stringify(combined);
        } catch {
          updatedPayslips = JSON.stringify(payslipsArr);
        }
      }

      let updatedExpCert = user.doc_exp_cert;
      if (req.body.doc_exp_cert && typeof req.body.doc_exp_cert === 'string' && req.body.doc_exp_cert.startsWith('[')) {
        updatedExpCert = req.body.doc_exp_cert;
      } else if (expCertArr && expCertArr.length > 0) {
        try {
          const prev = user.doc_exp_cert ? JSON.parse(user.doc_exp_cert) : [];
          const combined = Array.isArray(prev) ? [...prev, ...expCertArr] : expCertArr;
          updatedExpCert = JSON.stringify(combined);
        } catch {
          updatedExpCert = JSON.stringify(expCertArr);
        }
      }

      let updatedLastCompanyDocs = user.doc_last_company;
      if (req.body.doc_last_company && typeof req.body.doc_last_company === 'string' && req.body.doc_last_company.startsWith('[')) {
        updatedLastCompanyDocs = req.body.doc_last_company;
      } else if (lastCompanyArr && lastCompanyArr.length > 0) {
        try {
          const prev = user.doc_last_company ? JSON.parse(user.doc_last_company) : [];
          const combined = Array.isArray(prev) ? [...prev, ...lastCompanyArr] : lastCompanyArr;
          updatedLastCompanyDocs = JSON.stringify(combined);
        } catch {
          updatedLastCompanyDocs = JSON.stringify(lastCompanyArr);
        }
      }

      let updatedUploadedDocs = user.uploaded_documents;
      if (req.body.uploaded_documents && typeof req.body.uploaded_documents === 'string' && req.body.uploaded_documents.startsWith('[')) {
        updatedUploadedDocs = req.body.uploaded_documents;
      } else if (genericDocsArr && genericDocsArr.length > 0) {
        try {
          const prev = user.uploaded_documents ? JSON.parse(user.uploaded_documents) : [];
          const combined = Array.isArray(prev) ? [...prev, ...genericDocsArr] : genericDocsArr;
          updatedUploadedDocs = JSON.stringify(combined);
        } catch {
          updatedUploadedDocs = JSON.stringify(genericDocsArr);
        }
      }

      // Sanitize DOB (must be a valid date or null; empty string causes Postgres invalid input syntax for type date: "")
      let sanitizedDob = null;
      if (dob && typeof dob === "string" && dob.trim() && dob !== "null" && dob !== "undefined") {
        const d = new Date(dob.trim());
        if (!isNaN(d.getTime())) {
          sanitizedDob = dob.trim().split("T")[0];
        }
      } else if (user.dob) {
        if (typeof user.dob === "string" && user.dob.trim() && user.dob !== "null" && user.dob !== "undefined") {
          const d = new Date(user.dob.trim());
          if (!isNaN(d.getTime())) {
            sanitizedDob = user.dob.trim().split("T")[0];
          }
        } else if (user.dob instanceof Date && !isNaN(user.dob.getTime())) {
          sanitizedDob = user.dob.toISOString().split("T")[0];
        }
      }

      const updateData = {
        dob: sanitizedDob,
        gender: gender || user.gender,
        nationality: nationality || user.nationality,
        address_current: address_current !== undefined ? address_current : user.address_current,
        address_permanent: address_permanent !== undefined ? address_permanent : user.address_permanent,
        emergency_contact_name: emergency_contact_name !== undefined ? emergency_contact_name : user.emergency_contact_name,
        emergency_contact_phone: emergency_contact_phone !== undefined ? emergency_contact_phone : user.emergency_contact_phone,
        education: education || user.education,
        ...(resolveHighestQualification(req.body.highest_qualification, education || user.education) !== "Not Specified"
          ? { highest_qualification: resolveHighestQualification(req.body.highest_qualification, education || user.education) }
          : (req.body.highest_qualification ? { highest_qualification: req.body.highest_qualification.trim() } : {})),
        family_details: family_details || user.family_details,
        certifications: certifications || user.certifications,
        passport_visa: passport_visa || user.passport_visa,
        bank_details: bank_details || user.bank_details,
        blood_group: blood_group !== undefined ? blood_group : user.blood_group,
        religion: religion !== undefined ? religion : user.religion,
        total_experience: total_experience !== undefined ? total_experience : user.total_experience,
        previous_experience: previous_experience !== undefined ? previous_experience : user.previous_experience,
        marital_status: marital_status || user.marital_status
      };

      if (pan_no !== undefined) updateData.pan_no = (pan_no && pan_no.trim() && pan_no !== "null" && pan_no !== "undefined") ? pan_no.toUpperCase().trim() : null;
      if (aadhaar_no !== undefined) updateData.aadhaar_no = (aadhaar_no && aadhaar_no.trim() && aadhaar_no !== "null" && aadhaar_no !== "undefined") ? aadhaar_no.trim() : null;
      if (driving_license !== undefined) updateData.driving_license = (driving_license && driving_license.trim() && driving_license !== "null" && driving_license !== "undefined") ? driving_license.trim() : null;
      if (last_company_details !== undefined) updateData.last_company_details = last_company_details;

      if (personal_email !== undefined) {
        updateData.personal_email = (personal_email && personal_email.trim() && personal_email !== "null" && personal_email !== "undefined") ? personal_email.toLowerCase().trim() : null;
      }

      if (doc_resume) updateData.doc_resume = doc_resume;
      if (doc_id) updateData.doc_id = doc_id;
      if (doc_cert) updateData.doc_cert = doc_cert;
      if (profile_photo) updateData.profile_photo = profile_photo;
      if (doc_pan) updateData.doc_pan = doc_pan;
      if (doc_aadhaar) updateData.doc_aadhaar = doc_aadhaar;
      if (updatedPayslips !== undefined) updateData.doc_payslips = updatedPayslips;
      if (updatedExpCert !== undefined) updateData.doc_exp_cert = updatedExpCert;
      if (updatedLastCompanyDocs !== undefined) updateData.doc_last_company = updatedLastCompanyDocs;
      if (updatedUploadedDocs !== undefined) updateData.uploaded_documents = updatedUploadedDocs;

      let currentStatus = user.document_status || "Not Uploaded";
      const hasAnyNewDoc = doc_resume || doc_id || doc_cert || doc_pan || doc_aadhaar ||
        (payslipsArr && payslipsArr.length) || (expCertArr && expCertArr.length) ||
        (lastCompanyArr && lastCompanyArr.length) || (genericDocsArr && genericDocsArr.length);

      if (hasAnyNewDoc) {
        currentStatus = "Pending Verification";
      } else if (currentStatus === "Not Uploaded" && (user.doc_resume || user.doc_id || user.doc_cert || user.doc_pan || user.doc_aadhaar)) {
        currentStatus = "Pending Verification";
      }
      updateData.document_status = currentStatus;

      try {
        await user.update(updateData);
      } catch (updateErr) {
        console.warn("First user.update failed, auto-migrating missing columns and retrying:", updateErr.message);
        try {
          await sequelize.query(`
            ALTER TABLE users ADD COLUMN IF NOT EXISTS dob DATE;
            ALTER TABLE users ADD COLUMN IF NOT EXISTS gender VARCHAR(20);
            ALTER TABLE users ADD COLUMN IF NOT EXISTS nationality VARCHAR(50);
            ALTER TABLE users ADD COLUMN IF NOT EXISTS address_current TEXT;
            ALTER TABLE users ADD COLUMN IF NOT EXISTS address_permanent TEXT;
            ALTER TABLE users ADD COLUMN IF NOT EXISTS emergency_contact_name VARCHAR(100);
            ALTER TABLE users ADD COLUMN IF NOT EXISTS emergency_contact_phone VARCHAR(20);
            ALTER TABLE users ADD COLUMN IF NOT EXISTS education TEXT;
            ALTER TABLE users ADD COLUMN IF NOT EXISTS highest_qualification VARCHAR(150);
            ALTER TABLE users ADD COLUMN IF NOT EXISTS family_details TEXT;
            ALTER TABLE users ADD COLUMN IF NOT EXISTS doc_resume VARCHAR(255);
            ALTER TABLE users ADD COLUMN IF NOT EXISTS doc_id VARCHAR(255);
            ALTER TABLE users ADD COLUMN IF NOT EXISTS doc_cert VARCHAR(255);
            ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_photo VARCHAR(255);
            ALTER TABLE users ADD COLUMN IF NOT EXISTS blood_group VARCHAR(10);
            ALTER TABLE users ADD COLUMN IF NOT EXISTS religion VARCHAR(50);
            ALTER TABLE users ADD COLUMN IF NOT EXISTS total_experience TEXT;
            ALTER TABLE users ADD COLUMN IF NOT EXISTS previous_experience TEXT;
            ALTER TABLE users ADD COLUMN IF NOT EXISTS marital_status VARCHAR(50);
            ALTER TABLE users ADD COLUMN IF NOT EXISTS document_status VARCHAR(50) DEFAULT 'Not Uploaded';
            ALTER TABLE users ADD COLUMN IF NOT EXISTS certifications TEXT;
            ALTER TABLE users ADD COLUMN IF NOT EXISTS passport_visa TEXT;
            ALTER TABLE users ADD COLUMN IF NOT EXISTS bank_details TEXT;
            ALTER TABLE users ADD COLUMN IF NOT EXISTS salary_structure TEXT;
            ALTER TABLE users ADD COLUMN IF NOT EXISTS personal_email VARCHAR(255);
            ALTER TABLE users ADD COLUMN IF NOT EXISTS work_email VARCHAR(255);
            ALTER TABLE users ADD COLUMN IF NOT EXISTS pan_no VARCHAR(20);
            ALTER TABLE users ADD COLUMN IF NOT EXISTS aadhaar_no VARCHAR(20);
            ALTER TABLE users ADD COLUMN IF NOT EXISTS driving_license VARCHAR(50);
            ALTER TABLE users ADD COLUMN IF NOT EXISTS doc_pan VARCHAR(255);
            ALTER TABLE users ADD COLUMN IF NOT EXISTS doc_aadhaar VARCHAR(255);
            ALTER TABLE users ADD COLUMN IF NOT EXISTS doc_payslips TEXT;
            ALTER TABLE users ADD COLUMN IF NOT EXISTS doc_exp_cert TEXT;
            ALTER TABLE users ADD COLUMN IF NOT EXISTS doc_last_company TEXT;
            ALTER TABLE users ADD COLUMN IF NOT EXISTS uploaded_documents TEXT;
            ALTER TABLE users ADD COLUMN IF NOT EXISTS last_company_details TEXT;
            ALTER TABLE users ADD COLUMN IF NOT EXISTS reporting_manager_id VARCHAR(50);
            ALTER TABLE users ADD COLUMN IF NOT EXISTS hod_id VARCHAR(50);
            ALTER TABLE users ADD COLUMN IF NOT EXISTS hod_name VARCHAR(150);
            ALTER TABLE users ALTER COLUMN previous_experience TYPE TEXT;
            ALTER TABLE users ALTER COLUMN total_experience TYPE TEXT;
          `);
          await user.update(updateData);
        } catch (retryErr) {
          throw retryErr;
        }
      }

      // Sync to employees table
      try {
        const emp = await Employee.findOne({
          where: sequelize.where(
            sequelize.fn("LOWER", sequelize.col("employee_id")),
            targetCode.toLowerCase().trim()
          )
        });
        if (emp) {
          try {
            await emp.update(updateData);
          } catch (empErr) {
            try {
              await sequelize.query(`
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS dob DATE;
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS gender VARCHAR(20);
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS nationality VARCHAR(50);
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS address_current TEXT;
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS address_permanent TEXT;
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS emergency_contact_name VARCHAR(100);
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS emergency_contact_phone VARCHAR(20);
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS education TEXT;
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS highest_qualification VARCHAR(150);
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS family_details TEXT;
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS doc_resume VARCHAR(255);
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS doc_id VARCHAR(255);
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS doc_cert VARCHAR(255);
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS profile_photo VARCHAR(255);
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS blood_group VARCHAR(10);
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS religion VARCHAR(50);
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS total_experience TEXT;
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS previous_experience TEXT;
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS marital_status VARCHAR(50);
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS document_status VARCHAR(50) DEFAULT 'Not Uploaded';
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS certifications TEXT;
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS passport_visa TEXT;
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS bank_details TEXT;
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS salary_structure TEXT;
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS personal_email VARCHAR(255);
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS work_email VARCHAR(255);
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS pan_no VARCHAR(20);
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS aadhaar_no VARCHAR(20);
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS driving_license VARCHAR(50);
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS doc_pan VARCHAR(255);
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS doc_aadhaar VARCHAR(255);
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS doc_payslips TEXT;
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS doc_exp_cert TEXT;
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS doc_last_company TEXT;
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS uploaded_documents TEXT;
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS last_company_details TEXT;
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS reporting_manager_id VARCHAR(50);
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS hod_id VARCHAR(50);
                ALTER TABLE employees ADD COLUMN IF NOT EXISTS hod_name VARCHAR(150);
                ALTER TABLE employees ALTER COLUMN previous_experience TYPE TEXT;
                ALTER TABLE employees ALTER COLUMN total_experience TYPE TEXT;
              `);
              await emp.update(updateData);
            } catch (_) {}
          }
        }
      } catch (err) {
        console.error("Failed to sync detailed profile update to employees table:", err.message);
      }

      return res.json({
        success: true,
        message: "Detailed profile updated successfully",
        profile_photo: user.profile_photo,
        employee: {
          id: user.id,
          employee_id: user.employee_id,
          name: user.name,
          email: user.email,
          work_email: user.work_email,
          personal_email: user.personal_email,
          designation: user.designation,
          dept: user.dept,
          reporting_manager: user.reporting_manager,
          reporting_manager_id: user.reporting_manager_id,
          hod_id: user.hod_id,
          hod_name: user.hod_name,
          profile_photo: user.profile_photo,
          document_status: user.document_status,
          pan_no: user.pan_no,
          aadhaar_no: user.aadhaar_no,
          driving_license: user.driving_license,
          last_company_details: user.last_company_details,
          doc_pan: user.doc_pan,
          doc_aadhaar: user.doc_aadhaar,
          doc_payslips: user.doc_payslips,
          doc_exp_cert: user.doc_exp_cert,
          doc_last_company: user.doc_last_company,
          uploaded_documents: user.uploaded_documents
        }
      });
    } catch (err) {
      console.error("Update detailed profile error:", err);
      return res.status(500).json({ success: false, error: err.message || "Failed to update detailed profile" });
    }
  },

  // POST /api/auth/employees/verify-documents
  async verifyEmployeeDocuments(req, res) {
    try {
      const { employee_code, document_status } = req.body;
      if (!employee_code || !document_status) {
        return res.status(400).json({ error: "Employee ID and verification status are required" });
      }

      const user = await User.findOne({
        where: sequelize.where(
          sequelize.fn("LOWER", sequelize.col("employee_id")),
          employee_code.toLowerCase().trim()
        )
      });

      if (!user) {
        return res.status(404).json({ error: "Employee not found" });
      }

      await user.update({ document_status });

      try {
        const emp = await Employee.findOne({
          where: sequelize.where(
            sequelize.fn("LOWER", sequelize.col("employee_id")),
            employee_code.toLowerCase().trim()
          )
        });
        if (emp) {
          await emp.update({ document_status });
        }
      } catch (err) {
        console.error("Failed to sync verification status to employees table:", err.message);
      }

      return res.json({
        success: true,
        message: `Employee document status updated to ${document_status} successfully`,
        document_status
      });
    } catch (err) {
      console.error("Verify employee documents error:", err.message);
      return res.status(500).json({ error: "Failed to update document verification status" });
    }
  },

  // GET /api/auth/employees/:empId/salary or /api/salary/:code
  async getSalaryStructure(req, res) {
    try {
      const rawEmpId = req.params.empId || req.params.code || req.query.employee_code;
      if (!rawEmpId) {
        return res.status(400).json({ success: false, error: "Employee code is required" });
      }
      const empId = String(rawEmpId).replace(/^#/, "").trim();

      const user = await User.findOne({
        where: sequelize.where(
          sequelize.fn("LOWER", sequelize.col("employee_id")),
          empId.toLowerCase()
        )
      });

      if (!user) {
        return res.status(404).json({ success: false, error: "Employee not found" });
      }

      const globalEsiThreshold = await getGlobalEsiThreshold();
      const esiThreshold = user.esi_threshold != null && !isNaN(parseFloat(user.esi_threshold))
        ? parseFloat(user.esi_threshold)
        : globalEsiThreshold;

      let parsedStructure = null;
      if (user.salary_structure) {
        try {
          parsedStructure = typeof user.salary_structure === "string"
            ? JSON.parse(user.salary_structure)
            : user.salary_structure;
        } catch (e) {
          parsedStructure = null;
        }
      }

      const currentSalary = parseFloat(user.current_salary) || 0;

      let facilities = { advance: true, loan: true, insurance: true, gratuity: true };
      if (user.facilities) {
        try {
          facilities = typeof user.facilities === "string" ? JSON.parse(user.facilities) : user.facilities;
        } catch (e) {}
      } else if (parsedStructure && parsedStructure.facilities) {
        facilities = parsedStructure.facilities;
      }

      let basic = 0;
      let da = 0;
      let hra = 0;
      let allowance = 0;
      let conveyance = 0;
      let medical = 0;

      let professional_tax = 0;
      let income_tax = 0;
      let pf = 0;
      let esi = 0;
      let mediclaim = 0;
      let tds = 0;
      let lop = 0;

      if (parsedStructure && parsedStructure.earnings) {
        const e = parsedStructure.earnings;
        const d = parsedStructure.deductions || {};
        basic = parseFloat(e.basic) || 0;
        hra = parseFloat(e.hra) || 0;
        allowance = parseFloat(e.allowance) || 0;
        conveyance = parseFloat(e.conveyance) || 0;
        medical = parseFloat(e.medical) || 0;

        // Check if salary was edited in Employee profile without updating components
        const structGross = basic + hra + allowance + conveyance + medical;
        if (currentSalary > 0 && Math.abs(structGross - currentSalary) > 1) {
          basic = Math.round(currentSalary * 0.45);
          hra = Math.round(currentSalary * 0.40);
          conveyance = Math.round(currentSalary * 0.05) || 1600;
          medical = Math.round(currentSalary * 0.05) || 1250;
          allowance = Math.max(0, currentSalary - (basic + hra + conveyance + medical));
        }

        professional_tax = parseFloat(d.professional_tax) || 0;
        income_tax = parseFloat(d.income_tax) || 0;
        pf = parseFloat(d.pf) || 0;
        esi = parseFloat(d.esi) || 0;
        mediclaim = parseFloat(d.mediclaim) || 0;
        tds = parseFloat(d.tds) || 0;
        lop = parseFloat(d.lop) || 0;

        if (!facilities.insurance) {
          mediclaim = 0;
          esi = 0;
        } else {
          const totalSalaryCheck = (basic + hra + allowance + conveyance + medical) || currentSalary;
          if (totalSalaryCheck <= esiThreshold) {
            if (!esi && mediclaim) esi = mediclaim;
            mediclaim = 0;
          } else {
            if (!mediclaim && esi) mediclaim = esi;
            esi = 0;
          }
        }
      } else {
        // Standard default breakdown based on currentSalary (DA removed)
        if (currentSalary > 0) {
          basic = Math.round(currentSalary * 0.45);
          hra = Math.round(currentSalary * 0.40);
          conveyance = Math.round(currentSalary * 0.05) || 1600;
          medical = Math.round(currentSalary * 0.05) || 1250;
          const assigned = basic + hra + conveyance + medical;
          allowance = Math.max(0, currentSalary - assigned);

          pf = Math.round(basic * 0.12);
          if (!facilities.insurance) {
            esi = 0;
            mediclaim = 0;
          } else if (currentSalary <= esiThreshold) {
            esi = Math.round(currentSalary * 0.0075);
            mediclaim = 0;
          } else {
            esi = 0;
            mediclaim = currentSalary > 25000 ? 750 : 500;
          }
          professional_tax = currentSalary > 15000 ? 200 : 0;
          income_tax = 0;
          tds = 0;
          lop = 0;
        }
      }

      // Check Permanent status (Interns and employees under probation are ineligible for Advance, Loan, Insurance, Gratuity)
      const empType = (user.employment_type || "Permanent").trim();
      const desig = (user.designation || "").toLowerCase();
      const userStatus = (user.status || "").toLowerCase();
      const isIntern = empType.toLowerCase() === "intern" || desig.includes("intern");
      const isProbation = empType.toLowerCase() === "probation" || desig.includes("trainee") || desig.includes("probation") || userStatus.includes("probation");
      const isPermanent = !isIntern && !isProbation && (empType.toLowerCase() === "permanent" || userStatus === "active" || userStatus === "fulltime");
      const employmentType = isPermanent ? "Permanent" : (isIntern ? "Intern" : "Probation");

      // Extract adjustments (Advance Payment, Loan, Insurance) from structure
      const adj = parsedStructure?.adjustments || {};
      let advance_amount = isPermanent ? Math.min(100000, Math.max(0, parseFloat(adj.advance_amount) || 0)) : 0;
      let advance_deduction = isPermanent ? Math.min(advance_amount, Math.max(0, parseFloat(adj.advance_deduction || parsedStructure?.deductions?.advance_deduction) || 0)) : 0;
      let loan_amount = 0;
      if (isPermanent && parseFloat(adj.loan_amount) > 0) {
        loan_amount = Math.min(1000000, Math.max(100000, parseFloat(adj.loan_amount) || 0));
      }
      let loan_emi = isPermanent ? Math.max(0, parseFloat(adj.loan_emi || parsedStructure?.deductions?.loan_emi) || 0) : 0;
      let insurance_deduction = isPermanent ? Math.max(0, parseFloat(adj.insurance_deduction || parsedStructure?.deductions?.insurance) || 0) : 0;

      // Tenure in years based on joining_date for Gratuity
      let tenure_years = 0;
      if (user.joining_date) {
        const joinDate = new Date(user.joining_date);
        const now = new Date();
        const diffTime = Math.max(0, now - joinDate);
        tenure_years = Math.round((diffTime / (1000 * 60 * 60 * 24 * 365.25)) * 10) / 10;
      }

      // Gratuity calculation (Payment of Gratuity Act, 1972)
      const gratuity_accrual = isPermanent ? Math.round((basic * 15) / (26 * 12)) : 0;
      const total_gratuity = isPermanent ? Math.round((15 * basic * tenure_years) / 26) : 0;

      const gross_salary = basic + hra + allowance + conveyance + medical;
      const isEsiEligible = (gross_salary || currentSalary) <= esiThreshold;
      const total_deductions = professional_tax + income_tax + pf + (isEsiEligible ? esi : mediclaim) + insurance_deduction + advance_deduction + loan_emi + tds + lop;
      const net_salary = Math.max(0, gross_salary - total_deductions);

      return res.json({
        success: true,
        employee_code: user.employee_id,
        name: user.name,
        current_salary: user.current_salary,
        employment_type: employmentType,
        is_permanent: isPermanent,
        esi_threshold: esiThreshold,
        is_global_esi: user.esi_threshold == null,
        facilities: user.facilities ? (typeof user.facilities === "string" ? JSON.parse(user.facilities) : user.facilities) : { advance: true, loan: true, insurance: true, gratuity: true },
        salary: {
          earnings: {
            basic,
            hra,
            allowance,
            conveyance,
            medical
          },
          deductions: {
            professional_tax,
            income_tax,
            pf,
            esi: isEsiEligible ? esi : 0,
            mediclaim: !isEsiEligible ? mediclaim : 0,
            insurance: insurance_deduction,
            advance_deduction,
            loan_emi,
            tds,
            lop
          },
          adjustments: {
            is_permanent: isPermanent,
            employment_type: employmentType,
            advance_amount,
            advance_deduction,
            loan_amount,
            loan_emi,
            insurance_deduction,
            gratuity_accrual,
            total_gratuity,
            tenure_years
          },
          gross_salary,
          total_deductions,
          net_salary,
          esi_threshold: esiThreshold,
          is_global_esi: user.esi_threshold == null
        }
      });
    } catch (err) {
      console.error("Get salary structure error:", err);
      return res.status(500).json({ success: false, error: "Internal server error" });
    }
  },

  // POST /api/auth/employees/:empId/salary or /api/salary/:code
  async updateSalaryStructure(req, res) {
    try {
      const rawEmpId = req.params.empId || req.params.code || req.body.employee_code;
      if (!rawEmpId) {
        return res.status(400).json({ success: false, error: "Employee code is required" });
      }
      const empId = String(rawEmpId).replace(/^#/, "").trim();

      // Check role permissions: HR, Accounts, Payroll, or Admin can edit/restructure
      const userRole = (req.headers.role || (req.user && req.user.role) || req.body.role || "").toLowerCase();
      const isAuthorized = ["hr", "hrmanager", "admin", "accounts", "payroll"].includes(userRole);
      if (!isAuthorized) {
        return res.status(403).json({ success: false, error: "Access denied: Only HR or Accounts can edit salary structure" });
      }

      const user = await User.findOne({
        where: sequelize.where(
          sequelize.fn("LOWER", sequelize.col("employee_id")),
          empId.toLowerCase()
        )
      });

      if (!user) {
        return res.status(404).json({ success: false, error: "Employee not found" });
      }

      const {
        employment_type = "Permanent",
        basic = 0,
        hra = 0,
        allowance = 0,
        conveyance = 0,
        medical = 0,
        professional_tax = 0,
        income_tax = 0,
        pf = 0,
        esi = 0,
        mediclaim = 0,
        tds = 0,
        lop = 0,
        advance_amount = 0,
        advance_deduction = 0,
        loan_amount = 0,
        loan_emi = 0,
        insurance_deduction = 0
      } = req.body;

      const numBasic = Math.max(0, parseFloat(basic) || 0);
      const numHra = Math.max(0, parseFloat(hra) || 0);
      const numAllowance = Math.max(0, parseFloat(allowance) || 0);
      const numConveyance = Math.max(0, parseFloat(conveyance) || 0);
      const numMedical = Math.max(0, parseFloat(medical) || 0);

      const numPT = Math.max(0, parseFloat(professional_tax) || 0);
      const numIT = Math.max(0, parseFloat(income_tax) || 0);
      const numPf = Math.max(0, parseFloat(pf) || 0);

      const gross_salary = numBasic + numHra + numAllowance + numConveyance + numMedical;
      const globalEsiThreshold = await getGlobalEsiThreshold();
      const esiThreshold = user.esi_threshold != null && !isNaN(parseFloat(user.esi_threshold))
        ? parseFloat(user.esi_threshold)
        : globalEsiThreshold;
      const isEsiEligible = gross_salary <= esiThreshold;

      let facilities = { advance: true, loan: true, insurance: true, gratuity: true };
      if (user.facilities) {
        try { facilities = typeof user.facilities === "string" ? JSON.parse(user.facilities) : user.facilities; } catch {}
      } else if (req.body.facilities) {
        try { facilities = typeof req.body.facilities === "string" ? JSON.parse(req.body.facilities) : req.body.facilities; } catch {}
      }

      // Map ESI / Mediclaim based on eligibility and insurance facility
      let numEsi = 0;
      let numMediclaim = 0;
      if (!facilities.insurance) {
        numEsi = 0;
        numMediclaim = 0;
      } else if (isEsiEligible) {
        numEsi = Math.max(0, parseFloat(esi != null ? esi : mediclaim) || 0);
        numMediclaim = 0;
      } else {
        numMediclaim = Math.max(0, parseFloat(mediclaim != null ? mediclaim : esi) || 0);
        numEsi = 0;
      }

      // Permanent employee policy enforcement
      const isPermanent = String(employment_type).toLowerCase() === "permanent";
      const finalEmploymentType = isPermanent ? "Permanent" : (String(employment_type).toLowerCase().includes("intern") ? "Intern" : "Probation");

      // Advance Payment (up to 1 Lakh = 100,000)
      let numAdvanceAmount = 0;
      let numAdvanceDeduction = 0;
      if (isPermanent && facilities.advance) {
        numAdvanceAmount = Math.min(100000, Math.max(0, parseFloat(advance_amount) || 0));
        numAdvanceDeduction = Math.min(numAdvanceAmount, Math.max(0, parseFloat(advance_deduction) || 0));
      }

      // Loan (1 to 10 Lakhs = 100,000 to 1,000,000)
      let numLoanAmount = 0;
      let numLoanEmi = 0;
      if (isPermanent && facilities.loan && parseFloat(loan_amount) > 0) {
        numLoanAmount = Math.min(1000000, Math.max(100000, parseFloat(loan_amount) || 0));
        numLoanEmi = Math.max(0, parseFloat(loan_emi) || 0);
      }

      // Insurance
      let numInsurance = isPermanent && facilities.insurance ? Math.max(0, parseFloat(insurance_deduction) || 0) : 0;

      const numTds = Math.max(0, parseFloat(tds) || 0);
      const numLop = Math.max(0, parseFloat(lop) || 0);

      const total_deductions = numPT + numIT + numPf + numEsi + numMediclaim + numInsurance + numAdvanceDeduction + numLoanEmi + numTds + numLop;
      const net_salary = Math.max(0, gross_salary - total_deductions);

      const structureData = {
        employment_type: finalEmploymentType,
        is_permanent: isPermanent,
        earnings: {
          basic: numBasic,
          hra: numHra,
          allowance: numAllowance,
          conveyance: numConveyance,
          medical: numMedical
        },
        deductions: {
          professional_tax: numPT,
          income_tax: numIT,
          pf: numPf,
          esi: numEsi,
          mediclaim: numMediclaim,
          insurance: numInsurance,
          advance_deduction: numAdvanceDeduction,
          loan_emi: numLoanEmi,
          tds: numTds,
          lop: numLop
        },
        adjustments: {
          is_permanent: isPermanent,
          employment_type: finalEmploymentType,
          advance_amount: numAdvanceAmount,
          advance_deduction: numAdvanceDeduction,
          loan_amount: numLoanAmount,
          loan_emi: numLoanEmi,
          insurance_deduction: numInsurance
        },
        gross_salary,
        total_deductions,
        net_salary,
        facilities,
        esi_threshold: esiThreshold,
        updated_at: new Date().toISOString()
      };

      const structureJson = JSON.stringify(structureData);

      await user.update({
        employment_type: finalEmploymentType,
        salary_structure: structureJson,
        current_salary: gross_salary
      });

      // Sync to Employee table if exists
      try {
        const emp = await Employee.findOne({
          where: sequelize.where(
            sequelize.fn("LOWER", sequelize.col("employee_id")),
            empId.toLowerCase()
          )
        });
        if (emp) {
          await emp.update({
            employment_type: finalEmploymentType,
            salary_structure: structureJson,
            current_salary: gross_salary
          });
        }
      } catch (syncErr) {
        console.warn("Employee salary structure sync warning:", syncErr.message);
      }

      return res.json({
        success: true,
        message: "Salary structure updated successfully",
        employee_code: user.employee_id,
        current_salary: gross_salary,
        salary: structureData
      });
    } catch (err) {
      console.error("Update salary structure error:", err);
      return res.status(500).json({ success: false, error: "Internal server error" });
    }
  }
};

module.exports = EmployeeController;
