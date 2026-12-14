import { Body, Controller, Delete, Get, Header, HttpCode, Param, Patch, Post, Query, Req, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { AdminAuthGuard } from '../admin/admin-auth.guard';
import type { AuthenticatedPlatformRequest } from '../auth/request-auth-context';
import type { TheoryCopyInput, TheoryListQuery, TheoryPaperInput, TheoryQuestionInput, TheoryVisibilityInput } from './theory-content-contract';
import { attachmentFile, maxAttachmentSize, type AttachmentUpload } from './practical-attachment';
import { TeachingTheoryContentService } from './teaching-theory-content.service';

@Controller('admin/teaching/theory')
@UseGuards(AdminAuthGuard)
export class TeachingTheoryContentController {
  constructor(private readonly content: TeachingTheoryContentService) {}

  @Post('attachments') @Header('Cache-Control', 'no-store')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: maxAttachmentSize, files: 1, fields: 0, parts: 2 } }))
  upload(@Req() request: AuthenticatedPlatformRequest, @UploadedFile() file?: AttachmentUpload) {
    return this.content.uploadAttachment(request, file);
  }

  @Delete('attachments/:attachmentId') @Header('Cache-Control', 'no-store')
  deleteAttachment(@Req() request: AuthenticatedPlatformRequest, @Param('attachmentId') attachmentId: string) {
    return this.content.deleteAttachment(request, attachmentId);
  }

  @Get('template-candidates') @Header('Cache-Control', 'no-store')
  templateCandidates(@Req() request: AuthenticatedPlatformRequest, @Query() query: TheoryListQuery) {
    return this.content.templateCandidates(request, query);
  }

  @Get('template-candidates/:id') @Header('Cache-Control', 'no-store')
  templateCandidate(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Query('versionId') versionId: string) {
    return this.content.templateCandidate(request, id, versionId);
  }

  @Get('image-candidates') @Header('Cache-Control', 'no-store')
  imageCandidates(@Req() request: AuthenticatedPlatformRequest, @Query() query: TheoryListQuery) {
    return this.content.imageCandidates(request, query);
  }

  @Get('question-tags') @Header('Cache-Control', 'no-store')
  questionTags(@Req() request: AuthenticatedPlatformRequest, @Query('search') search?: string) {
    return this.content.questionTags(request, search);
  }

  @Get('questions')
  questions(@Req() request: AuthenticatedPlatformRequest, @Query() query: TheoryListQuery) {
    return this.content.questions(request, query);
  }

  @Get('questions/authors')
  questionAuthors(@Req() request: AuthenticatedPlatformRequest, @Query() query: TheoryListQuery) {
    return this.content.authors(request, 'questions', query);
  }

  @Get('questions/:id') @Header('Cache-Control', 'no-store')
  question(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Query('versionId') versionId?: string) {
    return this.content.question(request, id, versionId);
  }

  @Post('questions/selection-scores') @HttpCode(200) @Header('Cache-Control', 'no-store')
  selectionScores(@Req() request: AuthenticatedPlatformRequest, @Body('versionIds') versionIds: unknown) {
    return this.content.selectionScores(request, versionIds);
  }

  @Get('questions/:id/attachments/:attachmentId') @Header('Cache-Control', 'private, no-store') @Header('X-Content-Type-Options', 'nosniff')
  async attachment(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Param('attachmentId') attachmentId: string,
    @Query('versionId') versionId?: string) {
    return attachmentFile(await this.content.questionAttachment(request, id, attachmentId, versionId));
  }

  @Post('questions') @Header('Cache-Control', 'no-store')
  createQuestion(@Req() request: AuthenticatedPlatformRequest, @Body() input: TheoryQuestionInput) {
    return this.content.saveQuestion(request, input);
  }

  @Patch('questions/:id') @Header('Cache-Control', 'no-store')
  updateQuestion(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Body() input: TheoryQuestionInput) {
    return this.content.saveQuestion(request, input, id);
  }

  @Patch('questions/:id/visibility') @Header('Cache-Control', 'no-store')
  updateQuestionVisibility(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Body() input: TheoryVisibilityInput) {
    return this.content.setQuestionVisibility(request, id, input);
  }

  @Post('questions/:id/copy') @Header('Cache-Control', 'no-store')
  copyQuestion(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Body() input: TheoryCopyInput) {
    return this.content.copyQuestion(request, id, input);
  }

  @Delete('questions/:id')
  deleteQuestion(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Query('expectedVersion') expectedVersion: string) {
    return this.content.deleteQuestion(request, id, Number(expectedVersion));
  }

  @Get('papers')
  papers(@Req() request: AuthenticatedPlatformRequest, @Query() query: TheoryListQuery) {
    return this.content.papers(request, query);
  }

  @Get('papers/authors')
  paperAuthors(@Req() request: AuthenticatedPlatformRequest, @Query() query: TheoryListQuery) {
    return this.content.authors(request, 'papers', query);
  }

  @Get('papers/:id') @Header('Cache-Control', 'no-store')
  paper(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Query('versionId') versionId?: string) {
    return this.content.paper(request, id, versionId);
  }

  @Get('papers/:id/delete-preview') @Header('Cache-Control', 'no-store')
  paperDeletionPreview(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string) {
    return this.content.paperDeletionPreview(request, id);
  }

  @Post('papers') @Header('Cache-Control', 'no-store')
  createPaper(@Req() request: AuthenticatedPlatformRequest, @Body() input: TheoryPaperInput) {
    return this.content.savePaper(request, input);
  }

  @Patch('papers/:id') @Header('Cache-Control', 'no-store')
  updatePaper(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Body() input: TheoryPaperInput) {
    return this.content.savePaper(request, input, id);
  }

  @Patch('papers/:id/visibility') @Header('Cache-Control', 'no-store')
  updatePaperVisibility(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Body() input: TheoryVisibilityInput) {
    return this.content.setPaperVisibility(request, id, input);
  }

  @Post('papers/:id/copy') @Header('Cache-Control', 'no-store')
  copyPaper(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Body() input: TheoryCopyInput) {
    return this.content.copyPaper(request, id, input);
  }

  @Delete('papers/:id')
  deletePaper(@Req() request: AuthenticatedPlatformRequest, @Param('id') id: string, @Query('expectedVersion') expectedVersion: string) {
    return this.content.deletePaper(request, id, Number(expectedVersion));
  }
}
