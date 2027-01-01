const PET_STATUSES = new Set(['available', 'pending', 'sold']);

function petKey(petId) {
  return String(petId);
}

export async function addPet(req, res, next) {
  try {
    const { store, respond } = req.app.locals.plugins;
    const pet = { ...req.body };

    if (pet.id === undefined) {
      pet.id = await store.nextId('pets');
    } else if (await store.has('pets', petKey(pet.id))) {
      respond.sendError(req, res, 400, { message: `Pet ${pet.id} already exists` });
      return;
    }
    if (pet.status === undefined) {
      pet.status = 'available';
    }

    await store.put('pets', petKey(pet.id), pet);
    respond.send(req, res, 200, pet, 'Pet');
  } catch (error) {
    next(error);
  }
}

// Merge semantics per the Petstore spec: PUT accepts a partial Pet body, but
// the file store replaces records wholesale — so fields the client omits
// (notably status) are carried over from the stored record instead of being
// dropped.
export async function updatePet(req, res, next) {
  try {
    const { store, respond } = req.app.locals.plugins;
    const pet = { ...req.body };

    if (pet.id === undefined || pet.id === null) {
      respond.sendError(req, res, 400, { message: 'Invalid ID supplied' });
      return;
    }
    const existing = await store.get('pets', petKey(pet.id));
    if (!existing) {
      respond.sendError(req, res, 404, { message: 'Pet not found' });
      return;
    }
    if (pet.status === undefined && existing.status !== undefined) {
      pet.status = existing.status;
    }

    await store.put('pets', petKey(pet.id), pet);
    respond.send(req, res, 200, pet, 'Pet');
  } catch (error) {
    next(error);
  }
}

export async function findPetsByStatus(req, res, next) {
  try {
    const { store, respond } = req.app.locals.plugins;
    const pets = (await store.list('pets')).filter((pet) => pet.status === req.query.status);
    respond.send(req, res, 200, pets, 'Pet[]');
  } catch (error) {
    next(error);
  }
}

export async function findPetsByTags(req, res, next) {
  try {
    const { store, respond } = req.app.locals.plugins;
    const tags = Array.isArray(req.query.tags) ? req.query.tags : [req.query.tags];
    const wanted = new Set(tags);
    const pets = (await store.list('pets')).filter((pet) =>
      (pet.tags ?? []).some((tag) => wanted.has(tag.name)),
    );
    respond.send(req, res, 200, pets, 'Pet[]');
  } catch (error) {
    next(error);
  }
}

export async function getPetById(req, res, next) {
  try {
    const { store, respond } = req.app.locals.plugins;
    const pet = await store.get('pets', petKey(req.params.petId));
    if (!pet) {
      respond.sendError(req, res, 404, { message: 'Pet not found' });
      return;
    }
    respond.send(req, res, 200, pet, 'Pet');
  } catch (error) {
    next(error);
  }
}

// Spec's form-encoded update: only name and status are touchable. Status is
// re-validated against the spec's enum here even though express-openapi-validator
// already checks query params, so this handler stays correct if it is ever
// mounted without the validator stack.
export async function updatePetWithForm(req, res, next) {
  try {
    const { store, respond } = req.app.locals.plugins;
    const key = petKey(req.params.petId);
    const pet = await store.get('pets', key);
    if (!pet) {
      respond.sendError(req, res, 404, { message: 'Pet not found' });
      return;
    }

    const { name, status } = req.query;
    if (name !== undefined) {
      pet.name = name;
    }
    if (status !== undefined) {
      if (!PET_STATUSES.has(status)) {
        respond.sendError(req, res, 400, { message: 'Invalid status value' });
        return;
      }
      pet.status = status;
    }

    await store.put('pets', key, pet);
    respond.send(req, res, 200, pet, 'Pet');
  } catch (error) {
    next(error);
  }
}

export async function deletePet(req, res, next) {
  try {
    const { store, respond } = req.app.locals.plugins;
    const deleted = await store.delete('pets', petKey(req.params.petId));
    if (!deleted) {
      respond.sendError(req, res, 404, { message: 'Pet not found' });
      return;
    }
    res.status(200).end();
  } catch (error) {
    next(error);
  }
}

// Raw binary upload: middleware/10-body parses octet-stream into a Buffer.
// The spec declares no schema for the payload, so non-empty presence is the
// only content check; the file itself is stored opaquely under data/uploads/.
export async function uploadImage(req, res, next) {
  try {
    const { store, respond } = req.app.locals.plugins;
    const key = petKey(req.params.petId);
    const pet = await store.get('pets', key);
    if (!pet) {
      respond.sendError(req, res, 404, { message: 'Pet not found' });
      return;
    }
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      respond.sendError(req, res, 400, { message: 'No file uploaded' });
      return;
    }

    const saved = await store.saveUpload(key, req.body);
    const metadata =
      typeof req.query.additionalMetadata === 'string' && req.query.additionalMetadata.length > 0
        ? ` (${req.query.additionalMetadata})`
        : '';
    respond.send(
      req,
      res,
      200,
      {
        code: 200,
        type: 'success',
        message: `File uploaded: ${saved.relativePath}${metadata}`,
      },
      'ApiResponse',
    );
  } catch (error) {
    next(error);
  }
}
