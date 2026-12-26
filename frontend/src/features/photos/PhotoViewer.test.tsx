import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import * as api from './photoApi';
import PhotoViewer from './PhotoViewer';

vi.mock('./photoApi', async (original) => ({
  ...await original<typeof import('./photoApi')>(),
  listPhotoAlbums: vi.fn(), listPhotoFaces: vi.fn(), listPhotoPeople: vi.fn(), assignPhotoFace: vi.fn(), splitPhotoPerson: vi.fn(), createPhotoPerson: vi.fn(),
}));

const photo: api.Photo = {
  id: 'photo-1', title: null, filename: 'Lake.jpg', content_type: 'image/jpeg', width: 1600, height: 900,
  captured_at: '2026-10-24T12:00:00Z', added_at: '2026-10-24T13:00:00Z', camera: 'Lumina Camera', bytes: 42,
  favorite: false, visibility: 'private', thumbnail_url: '/api/photos/photo-1/image?width=400', preview_url: '/api/photos/photo-1/image?width=1200',
  original_url: '/api/photos/photo-1/original', deleted_at: null, album_ids: [], person_ids: ['person-1'], can_edit: true,
};
const person = (id: string, name: string | null): api.PhotoPerson => ({ id, name, photo_count: 4, face_count: 5, thumbnail_url: null, hidden: false, revision: 1 });

describe('PhotoViewer face corrections', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.listPhotoAlbums).mockResolvedValue({ items: [] });
    vi.mocked(api.listPhotoFaces).mockResolvedValue({ items: [{ id: 'face-1', person_id: 'person-1', box: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 }, confidence: 0.95, thumbnail_url: '/api/photo-faces/face-1/image' }] });
    vi.mocked(api.listPhotoPeople).mockResolvedValue({ items: [person('person-1', 'Alex'), person('person-2', 'Sam')], next_offset: null });
    vi.mocked(api.assignPhotoFace).mockResolvedValue({ id: 'face-1', person_id: 'person-2', assignment_source: 'manual' });
    vi.mocked(api.splitPhotoPerson).mockResolvedValue({ person: person('person-3', null) });
    vi.mocked(api.createPhotoPerson).mockResolvedValue({ person: person('person-4', 'Jamie') });
  });

  it('reassigns a mistaken face and can separate it into a new group', async () => {
    render(<PhotoViewer onClose={vi.fn()} onNearEnd={vi.fn()} onPatch={vi.fn()} photoId={photo.id} photos={[photo]} />);
    await userEvent.click(screen.getByRole('button', { name: 'Show photo details' }));
    const assignment = await screen.findByRole('combobox', { name: 'Person for face 1' });
    await userEvent.click(assignment);
    await userEvent.click(screen.getByRole('option', { name: 'Sam' }));
    expect(api.assignPhotoFace).toHaveBeenCalledWith('face-1', 'person-2');
    await userEvent.click(screen.getByRole('button', { name: 'Separate into new group' }));
    await waitFor(() => expect(api.listPhotoPeople).toHaveBeenCalledTimes(3));
    expect(api.splitPhotoPerson).toHaveBeenCalledWith('person-2', ['face-1']);
  });

  it('shows faces during pagination and shares 2,000 people across ten editable photos', async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    vi.mocked(api.listPhotoPeople).mockImplementation(async (_includeHidden, _signal, offset = 0, limit = 200) => {
      const next = offset + limit;
      if (next === 2000) await pending;
      return {
        items: Array.from({ length: limit }, (_, i) => person(`person-${offset + i + 1}`, `Person ${offset + i + 1}`)),
        next_offset: next < 2000 ? next : null,
      };
    });
    const photos = Array.from({ length: 10 }, (_, i) => ({ ...photo, id: `photo-${i + 1}` }));
    const faces = vi.mocked(api.listPhotoFaces).getMockImplementation()!;
    vi.mocked(api.listPhotoFaces).mockImplementation((id, signal) =>
      id === photos[0].id || id === photos[9].id ? faces(id, signal) : Promise.resolve({ items: [] }));
    const viewer = (index: number) => <PhotoViewer onClose={vi.fn()} onNearEnd={vi.fn()} onPatch={vi.fn()} photoId={photos[index].id} photos={photos} />;
    const { rerender } = render(viewer(0));
    await userEvent.click(screen.getByRole('button', { name: 'Show photo details' }));
    const picker = () => screen.findByRole('combobox', { name: 'Person for face 1' });
    await picker();
    expect(api.listPhotoPeople).toHaveBeenLastCalledWith(true, expect.any(AbortSignal), 1800, 200);
    rerender(viewer(1));
    await waitFor(() => expect(api.listPhotoFaces).toHaveBeenLastCalledWith(photos[1].id, expect.any(AbortSignal)));
    await act(async () => { finish(); });
    for (let index = 2; index < photos.length; index++) {
      rerender(viewer(index));
      await waitFor(() => expect(api.listPhotoFaces).toHaveBeenLastCalledWith(photos[index].id, expect.any(AbortSignal)));
    }
    await userEvent.click(await picker());
    expect(await screen.findByRole('option', { name: 'Person 2000' })).toBeTruthy();
    expect(api.listPhotoPeople).toHaveBeenCalledTimes(10);
  });

  it('drops owner suggestions when edit access changes on the same photo', async () => {
    const viewer = (editable: boolean) => <PhotoViewer onClose={vi.fn()} onNearEnd={vi.fn()} onPatch={vi.fn()} photoId={photo.id} photos={[{ ...photo, can_edit: editable }]} />;
    const { rerender } = render(viewer(true));
    await userEvent.click(screen.getByRole('button', { name: 'Show photo details' }));
    await screen.findAllByText('Alex');
    rerender(viewer(false));
    expect(screen.queryByText('People in this photo')).toBeNull();
    expect(api.listPhotoFaces).toHaveBeenCalledTimes(1);
    expect(api.listPhotoPeople).toHaveBeenCalledTimes(1);
    vi.mocked(api.listPhotoPeople).mockResolvedValue({ items: [person('person-1', 'Morgan')], next_offset: null });
    rerender(viewer(true));
    await screen.findAllByText('Morgan');
    expect(screen.queryAllByText('Alex')).toHaveLength(0);
  });

  it('names a single ungrouped face as a new person', async () => {
    const onPatch = vi.fn();
    vi.mocked(api.listPhotoFaces).mockResolvedValue({ items: [{ id: 'face-1', person_id: null, box: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 }, confidence: 0.95, thumbnail_url: null }] });
    render(<PhotoViewer onClose={vi.fn()} onNearEnd={vi.fn()} onPatch={onPatch} photoId={photo.id} photos={[{ ...photo, person_ids: [] }]} />);
    await userEvent.click(screen.getByRole('button', { name: 'Show photo details' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Name person' }));
    await userEvent.type(screen.getByLabelText('Name'), 'Jamie');
    await userEvent.click(screen.getByRole('button', { name: 'Save person' }));
    expect(api.createPhotoPerson).toHaveBeenCalledWith('Jamie', ['face-1']);
    expect(onPatch).toHaveBeenCalledWith(expect.objectContaining({ person_ids: ['person-4'] }));
  });
});
