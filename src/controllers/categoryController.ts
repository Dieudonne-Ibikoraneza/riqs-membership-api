import { Request, Response } from 'express';
import { prisma } from '../config/db';
import { normalizeCategoryDescription, InvalidCategoryDescription } from '../services/categoryDescription';
import defaultDescriptions from '../config/categoryDescriptions.json';
import { PracticeLocation, EntityType } from '@prisma/client';

// 1. Fetch all membership categories (public — needed by frontend registration wizard)
export async function getAllCategories(req: Request, res: Response) {
  try {
    const { location, entityType } = req.query;
    
    const whereClause: any = {};
    if (location) whereClause.location = location as PracticeLocation;
    if (entityType) whereClause.entityType = entityType as EntityType;

    const categories = await prisma.membershipCategory.findMany({
      where: whereClause,
      orderBy: [
        { location: 'asc' },
        { entityType: 'asc' },
        { categoryName: 'asc' }
      ]
    });

    // Formatting to snake_case for frontend compatibility since our Prisma schema maps to camelCase
    const formattedCategories = categories.map(cat => ({
      id: cat.id,
      location: cat.location,
      entity_type: cat.entityType,
      category_name: cat.categoryName,
      category_code: cat.categoryCode,
      description: cat.description,
      processing_fee: cat.processingFee,
      currency: cat.currency,
      first_year_fee: cat.annualRenewalFee,
      annual_renewal_fee: cat.annualRenewalFee,
      stamp_fee: cat.stampFee,
      supported_honors: cat.supportedHonors,
      required_documents: cat.requiredDocuments,
      optional_documents: cat.optionalDocuments
    }));

    return res.status(200).json({ categories: formattedCategories });
  } catch (error: any) {
    console.error('[Get Categories] Error:', error.message);
    return res.status(500).json({ error: 'Internal server error fetching membership categories.' });
  }
}

// 2. Fetch a single category by ID
export async function getCategoryById(req: Request, res: Response) {
  try {
    const { id } = req.params;
    const cat = await prisma.membershipCategory.findUnique({ where: { id } });

    if (!cat) {
      return res.status(404).json({ error: 'Membership category not found.' });
    }

    const formattedCategory = {
      id: cat.id,
      location: cat.location,
      entity_type: cat.entityType,
      category_name: cat.categoryName,
      category_code: cat.categoryCode,
      description: cat.description,
      processing_fee: cat.processingFee,
      currency: cat.currency,
      first_year_fee: cat.annualRenewalFee,
      annual_renewal_fee: cat.annualRenewalFee,
      stamp_fee: cat.stampFee,
      supported_honors: cat.supportedHonors,
      required_documents: cat.requiredDocuments,
      optional_documents: cat.optionalDocuments
    };

    return res.status(200).json({ category: formattedCategory });
  } catch (error: any) {
    console.error('[Get Category By ID] Error:', error.message);
    return res.status(500).json({ error: 'Internal server error fetching category details.' });
  }
}

// 3. Update Category (Admin Only)
export async function updateCategory(req: Request, res: Response) {
  try {
    const { id } = req.params;
    const {
      category_name,
      category_code,
      description,
      processing_fee,
      currency,
      first_year_fee,
      annual_renewal_fee,
      stamp_fee,
      supported_honors,
      required_documents,
      optional_documents
    } = req.body;

    const existingCat = await prisma.membershipCategory.findUnique({ where: { id } });
    if (!existingCat) {
      return res.status(404).json({ error: 'Membership category not found.' });
    }

    
    const updatedCat = await prisma.membershipCategory.update({
      where: { id },
      data: {
        ...(description !== undefined && { description: normalizeCategoryDescription(description) }),
        categoryName: category_name !== undefined ? category_name : existingCat.categoryName,
        categoryCode: category_code !== undefined ? category_code : existingCat.categoryCode,
        processingFee: processing_fee !== undefined ? processing_fee : existingCat.processingFee,
        currency: currency !== undefined ? currency : existingCat.currency,
        annualRenewalFee: annual_renewal_fee ?? first_year_fee ?? existingCat.annualRenewalFee,
        stampFee: stamp_fee !== undefined ? stamp_fee : existingCat.stampFee,
        supportedHonors: supported_honors !== undefined && Array.isArray(supported_honors) ? supported_honors : (existingCat.supportedHonors as any),
        requiredDocuments: required_documents !== undefined && Array.isArray(required_documents) ? required_documents : (existingCat.requiredDocuments as any),
        optionalDocuments: optional_documents !== undefined && Array.isArray(optional_documents) ? optional_documents : (existingCat.optionalDocuments as any),
      }
    });

    // Handle revoking removed honorable mentions from members
    const oldHonors = ((existingCat.supportedHonors as any[]) || []).map((h: any) => typeof h === 'string' ? h : h.name);
    const newHonors = ((updatedCat.supportedHonors as any[]) || []).map((h: any) => typeof h === 'string' ? h : h.name);
    const removedHonors = oldHonors.filter((h: string) => !newHonors.includes(h));

    if (removedHonors.length > 0) {
      // Find members who might have these honors
      const members = await prisma.member.findMany({});
      for (const member of members) {
        let currentHonors = (member.honors as string[]) || [];
        if (!Array.isArray(currentHonors)) currentHonors = [];
        
        const initialLen = currentHonors.length;
        currentHonors = currentHonors.filter((h: string) => !removedHonors.includes(h));
        
        if (currentHonors.length !== initialLen) {
          let isFellow = member.isFellow;
          let isHonorary = member.isHonorary;
          
          if (removedHonors.includes('Fellow')) isFellow = false;
          if (removedHonors.includes('Honorary Member') || removedHonors.includes('Honorary')) isHonorary = false;

          await prisma.member.update({
            where: { id: member.id },
            data: {
              honors: currentHonors,
              isFellow,
              isHonorary
            }
          });
        }
      }
    }


    return res.status(200).json({
      message: 'Category updated successfully.',
      category: {
        id: updatedCat.id,
        location: updatedCat.location,
        entity_type: updatedCat.entityType,
        category_name: updatedCat.categoryName,
        category_code: updatedCat.categoryCode,
        description: updatedCat.description,
        processing_fee: updatedCat.processingFee,
        currency: updatedCat.currency,
        first_year_fee: updatedCat.annualRenewalFee,
        annual_renewal_fee: updatedCat.annualRenewalFee,
        stamp_fee: updatedCat.stampFee,
        supported_honors: updatedCat.supportedHonors,
        required_documents: updatedCat.requiredDocuments,
        optional_documents: updatedCat.optionalDocuments
      }
    });
  } catch (error: any) {
    if (error instanceof InvalidCategoryDescription) return res.status(400).json({ error: error.message });
    console.error('[Update Category] Error:', error.message);
    return res.status(500).json({ error: 'Internal server error updating category.' });
  }
}

// 4. Create Category (Admin Only)
export async function createCategory(req: Request, res: Response) {
  try {
    const {
      location,
      entity_type,
      category_name,
      category_code,
      description,
      processing_fee,
      currency,
      first_year_fee,
      annual_renewal_fee,
      stamp_fee,
      supported_honors,
      required_documents,
      optional_documents
    } = req.body;

    if (!location || !entity_type || !category_name || !category_code || processing_fee === undefined || (annual_renewal_fee === undefined && first_year_fee === undefined)) {
      return res.status(400).json({ error: 'Missing required fields to create a category.' });
    }

    const newCat = await prisma.membershipCategory.create({
      data: {
        location: location as PracticeLocation,
        entityType: entity_type as EntityType,
        categoryName: category_name,
        description: normalizeCategoryDescription(description === undefined ? defaultDescriptions.default : description),
        categoryCode: category_code,
        processingFee: processing_fee,
        currency: currency || 'RWF',
        annualRenewalFee: annual_renewal_fee ?? first_year_fee,
        stampFee: stamp_fee || 0.00,
        supportedHonors: supported_honors || [],
        requiredDocuments: required_documents || [],
        optionalDocuments: optional_documents || [],
      }
    });

    return res.status(201).json({
      message: 'Category created successfully.',
      category: {
        id: newCat.id,
        location: newCat.location,
        entity_type: newCat.entityType,
        category_name: newCat.categoryName,
        category_code: newCat.categoryCode,
        description: newCat.description,
        processing_fee: newCat.processingFee,
        currency: newCat.currency,
        first_year_fee: newCat.annualRenewalFee,
        annual_renewal_fee: newCat.annualRenewalFee,
        stamp_fee: newCat.stampFee,
        supported_honors: newCat.supportedHonors,
        required_documents: newCat.requiredDocuments,
        optional_documents: newCat.optionalDocuments
      }
    });
  } catch (error: any) {
    if (error instanceof InvalidCategoryDescription) return res.status(400).json({ error: error.message });
    console.error('[Create Category] Error:', error.message);
    if (error.code === 'P2002') {
      return res.status(409).json({ error: 'A category with this name already exists.' });
    }
    return res.status(500).json({ error: 'Internal server error creating category.' });
  }
}

// 5. Delete Category (Admin Only)
export async function deleteCategory(req: Request, res: Response) {
  try {
    const { id } = req.params;

    // Check if category exists
    const existingCat = await prisma.membershipCategory.findUnique({ where: { id } });
    if (!existingCat) {
      return res.status(404).json({ error: 'Membership category not found.' });
    }

    // Optional: Check if there are applications tied to this category before deleting
    const appsCount = await prisma.application.count({ where: { categoryId: id } });
    if (appsCount > 0) {
      return res.status(400).json({ error: 'Cannot delete this category because there are applications tied to it.' });
    }

    await prisma.membershipCategory.delete({ where: { id } });

    return res.status(200).json({ message: 'Category deleted successfully.' });
  } catch (error: any) {
    console.error('[Delete Category] Error:', error.message);
    return res.status(500).json({ error: 'Internal server error deleting category.' });
  }
}
