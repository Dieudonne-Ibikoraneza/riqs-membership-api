ALTER TABLE membership_categories ADD COLUMN description TEXT NOT NULL DEFAULT '';

-- Initial guidance is editable in System Settings; seed reruns preserve administrator edits.
UPDATE membership_categories SET description = CASE category_code
  WHEN 'StQS' THEN '<p>For students beginning their journey in quantity surveying. Review the student registration documents and institutional details required for your application.</p>'
  WHEN 'GrQST' THEN '<p>For graduates entering the quantity surveying technologist route. Membership begins at graduate level, with mentorship and practical experience supporting progression to Associate or Technologist membership.</p>'
  WHEN 'GrQS' THEN '<p>For graduates entering the professional quantity surveying route. Membership begins at graduate level, with mentorship and practical experience supporting progression to Associate or Professional membership.</p>'
  WHEN 'AsQST' THEN '<p>For members progressing along the Associate Quantity Surveying Technologist route. Continue developing practical experience and prepare for the applicable APC assessment to progress to Technologist membership.</p>'
  WHEN 'AsQS' THEN '<p>For members progressing along the Associate Quantity Surveyor route. Continue developing practical experience and prepare for the applicable APC assessment to progress to Professional membership.</p>'
  WHEN 'TcQS' THEN '<p>For Quantity Surveying Technologist membership. Review the applicable assessment, supporting documents and membership fees for this category.</p>'
  WHEN 'PrQS' THEN '<p>For Professional Quantity Surveyor membership. Review the applicable assessment, supporting documents and membership fees for this category.</p>'
  WHEN 'LQS' THEN '<p>Life membership category. Contact the RIQS Secretariat for guidance on eligibility and the administrative approval process.</p>'
  WHEN 'HQS' THEN '<p>Honorary membership category. Contact the RIQS Secretariat for guidance on nomination and the administrative approval process.</p>'
  WHEN 'VQS' THEN '<p>Visiting membership for non-Rwandan applicants. Contact the RIQS Secretariat for guidance on the applicable registration process.</p>'
  WHEN 'F-TcQS' THEN '<p>For non-Rwandan applicants seeking Quantity Surveying Technologist membership. Review the qualifications, professional registration evidence and other documents requested for this category.</p>'
  WHEN 'F-PrQS' THEN '<p>For non-Rwandan applicants seeking Professional Quantity Surveyor membership. Review the qualifications, professional registration evidence and other documents requested for this category.</p>'
  WHEN 'LF-SM' THEN '<p>For Rwandan quantity surveying firms with annual turnover below RWF 50 million. Prepare the company registration, ownership and supporting documents requested for this category.</p>'
  WHEN 'LF-MD' THEN '<p>For Rwandan quantity surveying firms with annual turnover between RWF 50 million and RWF 100 million. Prepare the company registration, ownership and supporting documents requested for this category.</p>'
  WHEN 'LF-LG' THEN '<p>For Rwandan quantity surveying firms with annual turnover above RWF 100 million. Prepare the company registration, ownership and supporting documents requested for this category.</p>'
  WHEN 'FF-SM' THEN '<p>For non-Rwandan quantity surveying firms with annual turnover below USD 100,000. Prepare the company registration, ownership and supporting documents requested for this category.</p>'
  WHEN 'FF-MD' THEN '<p>For non-Rwandan quantity surveying firms with annual turnover between USD 100,000 and USD 500,000. Prepare the company registration, ownership and supporting documents requested for this category.</p>'
  WHEN 'FF-LG' THEN '<p>For non-Rwandan quantity surveying firms with annual turnover above USD 500,000. Prepare the company registration, ownership and supporting documents requested for this category.</p>'
  ELSE '<p>Review the membership requirements and supporting documents for this category before submitting your application. Contact the RIQS Secretariat if you need guidance.</p>'
END;
