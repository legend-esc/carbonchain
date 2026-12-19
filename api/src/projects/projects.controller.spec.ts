import 'reflect-metadata';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Test, TestingModule } from '@nestjs/testing';
import { ProjectsController } from './projects.controller';
import { ProjectsService } from './projects.service';
import { OpenSearchService } from './opensearch.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';

describe('ProjectsController (#1542)', () => {
  let controller: ProjectsController;

  const mockProjectsService = {
    createProject: jest.fn(),
    getProjectAsync: jest.fn(),
    listProjects: jest.fn(),
    verifyProjectCid: jest.fn(),
  };

  const mockOpenSearchService = {
    search: jest.fn(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [ProjectsController],
      providers: [
        { provide: ProjectsService, useValue: mockProjectsService },
        { provide: OpenSearchService, useValue: mockOpenSearchService },
      ],
    }).compile();

    controller = module.get<ProjectsController>(ProjectsController);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('POST /projects auth guard', () => {
    it('protects create() with JwtAuthGuard', () => {
      const guards = Reflect.getMetadata(
        GUARDS_METADATA,
        ProjectsController.prototype.create,
      );
      expect(guards).toBeDefined();
      expect(guards).toContain(JwtAuthGuard);
    });
  });

  describe('GET /projects pagination', () => {
    it('defaults to page=1 and limit=20 when omitted', async () => {
      mockProjectsService.listProjects.mockResolvedValueOnce([]);
      await controller.list();
      expect(mockProjectsService.listProjects).toHaveBeenCalledWith(1, 20);
    });

    it('clamps limit to 1–100 and page to >= 1', async () => {
      mockProjectsService.listProjects.mockResolvedValue([]);

      await controller.list('0', '500');
      expect(mockProjectsService.listProjects).toHaveBeenLastCalledWith(1, 100);

      await controller.list('-3', '0');
      expect(mockProjectsService.listProjects).toHaveBeenLastCalledWith(1, 1);

      await controller.list('2', '50');
      expect(mockProjectsService.listProjects).toHaveBeenLastCalledWith(2, 50);
    });

    it('defaults safely on non-numeric page and limit', async () => {
      mockProjectsService.listProjects.mockResolvedValueOnce([]);
      await controller.list('abc', 'xyz');
      expect(mockProjectsService.listProjects).toHaveBeenCalledWith(1, 20);
    });
  });

  describe('GET /projects/search NaN guards', () => {
    it('defaults non-numeric page and pageSize instead of passing NaN', async () => {
      mockOpenSearchService.search.mockResolvedValueOnce({
        hits: [],
        total: 0,
        page: 1,
        pageSize: 10,
        facets: { methodologies: [], countries: [] },
      });

      await controller.search('forest', undefined, undefined, 'abc', 'def');

      expect(mockOpenSearchService.search).toHaveBeenCalledWith({
        q: 'forest',
        methodology: undefined,
        country: undefined,
        page: 1,
        pageSize: 10,
      });
    });

    it('clamps numeric page >= 1 and pageSize within 1–100', async () => {
      mockOpenSearchService.search.mockResolvedValue({
        hits: [],
        total: 0,
        page: 1,
        pageSize: 10,
        facets: { methodologies: [], countries: [] },
      });

      await controller.search('carbon', 'REDD+', 'BR', '0', '250');
      expect(mockOpenSearchService.search).toHaveBeenLastCalledWith({
        q: 'carbon',
        methodology: 'REDD+',
        country: 'BR',
        page: 1,
        pageSize: 100,
      });

      await controller.search('carbon', undefined, undefined, '3', '-5');
      expect(mockOpenSearchService.search).toHaveBeenLastCalledWith({
        q: 'carbon',
        methodology: undefined,
        country: undefined,
        page: 3,
        pageSize: 1,
      });
    });
  });
});
