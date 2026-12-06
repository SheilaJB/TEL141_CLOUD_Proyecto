package com.example.g3.placementservice.placement.activity;

import com.example.g3.placementservice.placement.application.PlacementReserveResponse;
import com.example.g3.placementservice.placement.application.PlacementFailureException;
import com.example.g3.placementservice.placement.application.PlacementService;
import com.example.g3.placementservice.placement.reservation.ReservationConflictException;
import com.example.g3.placementservice.placement.reservation.ReservationStateException;
import io.temporal.failure.ApplicationFailure;
import java.util.Objects;
import org.springframework.stereotype.Component;

@Component
public class PlacementTemporalActivitiesImpl implements PlacementTemporalActivities {

    private static final String CAPACITY_EXCEEDED = "CapacityExceeded";
    private static final String CONFLICT = "Conflict";
    private static final String PLACEMENT_INTERNAL_ERROR = "PLACEMENT_INTERNAL_ERROR";

    private final PlacementService placementService;

    public PlacementTemporalActivitiesImpl(PlacementService placementService) {
        this.placementService = Objects.requireNonNull(placementService, "placementService");
    }

    private static String canonicalCode(String code) {
        if ("CAPACITY_EXCEEDED".equals(code)) {
            return CAPACITY_EXCEEDED;
        }
        if ("CONFLICT".equals(code)) {
            return CONFLICT;
        }
        return code;
    }

    private static String describe(RuntimeException exception, String reason) {
        String detail = exception.getMessage();
        if (reason == null || reason.isBlank()) {
            return detail;
        }
        return detail + " (" + reason + ")";
    }

    @Override
    public PlacementReserveResponse reserve(long deploymentId) {
        try {
            return placementService.reserve(deploymentId);
        } catch (PlacementFailureException exception) {
            throw ApplicationFailure.newNonRetryableFailure(
                    describe(exception, exception.reason()),
                    canonicalCode(exception.code()),
                    exception.reason());
        } catch (ReservationConflictException exception) {
            // Carrera de contadores: la capacidad se agotó entre el snapshot y la reserva.
            throw ApplicationFailure.newNonRetryableFailure(
                    exception.getMessage(), CAPACITY_EXCEEDED, "reservation_conflict");
        } catch (ReservationStateException exception) {
            // Reservas previas que no cuadran con el plan: estado/carrera inválida.
            throw ApplicationFailure.newNonRetryableFailure(
                    exception.getMessage(), CONFLICT, "reservation_state");
        } catch (RuntimeException exception) {
            throw ApplicationFailure.newNonRetryableFailure(
                    exception.getMessage(), PLACEMENT_INTERNAL_ERROR);
        }
    }

    @Override
    public void rollbackReservation(long deploymentId) {
        try {
            placementService.rollbackReservation(deploymentId);
        } catch (ReservationConflictException | ReservationStateException exception) {
            throw ApplicationFailure.newNonRetryableFailure(
                    exception.getMessage(), CONFLICT, "reservation_state");
        } catch (RuntimeException exception) {
            //LOGGER.error("Placement rollback failed for deployment {}", deploymentId, exception);
            throw ApplicationFailure.newNonRetryableFailure(
                    exception.getMessage(), PLACEMENT_INTERNAL_ERROR);
        }
    }

    @Override
    public void finalizeReservation(long deploymentId) {
        try {
            placementService.finalizeReservation(deploymentId);
        } catch (ReservationConflictException | ReservationStateException exception) {
            throw ApplicationFailure.newNonRetryableFailure(
                    exception.getMessage(), CONFLICT, "reservation_state");
        } catch (RuntimeException exception) {
            //LOGGER.error("Placement finalize failed for deployment {}", deploymentId, exception);
            throw ApplicationFailure.newNonRetryableFailure(
                    exception.getMessage(), PLACEMENT_INTERNAL_ERROR);
        }
    }
}
